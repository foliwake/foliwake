// Races and recoveries of uploads (file-layer §6.2): two attempts at one spooled part, a completion that died after
// the object was written, a stored object whose bytes are not its hash, a part repeated after the site's settings
// changed, a session declared again with another size, a client between server processes that lose each other's
// parts, and request bodies the routes refuse. Every server process has a scratch folder of its own (spool.ts): two
// processes are two sites with one store and a scratch folder each; within one, attempts take turns and pin parts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, open, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore, putImmutable } from '@foliwake/versioned-repository/store';

import { answerBatch } from '../../dist/files/upload/batch.js';
import { uploadFile } from '../../dist/files/upload/client.js';
import { endUnfinished } from '../../dist/files/upload/claims.js';
import { BodyBudget } from '../../dist/files/upload/body-budget.js';
import { completeUpload } from '../../dist/files/upload/complete.js';
import { declare } from '../../dist/files/upload/declared.js';
import { receivePart } from '../../dist/files/upload/parts.js';
import { openSessionOf } from '../../dist/files/upload/session-state.js';
import { createSession, readSession, updateSession, writeClaim } from '../../dist/files/upload/sessions.js';
import { processScratchDir, removeAbandonedFolders } from '../../dist/files/upload/scratch-folder.js';
import {
  chargedBytes,
  holdSpooled,
  pruneSpool,
  removeSpool,
  spoolBudgetOf,
  spoolPart,
  sweepScratch,
} from '../../dist/files/upload/spool.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { MiB, SETTINGS, batch, localFile, mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

/** A memory store without the multipart members, as the filesystem store is: uploads spool. */
function withoutMultipart(store) {
  const { createMultipart, putPart, completeMultipartCreateOnly, abortMultipart, multipartCreateOnly, ...rest } = store;
  return rest;
}

const sendParts = (context, id, bytes) => sendPartsFrom(context, id, bytes, 1);

const stop = () => Promise.reject(new Error('stopped'));

/** Sends the parts of `bytes` (parts of 1 MiB) into a session, as its uploader, from part `from` on. */
async function sendPartsFrom(context, id, bytes, from) {
  for (let n = from; (n - 1) * MiB < bytes.length; n++) {
    const piece = bytes.subarray((n - 1) * MiB, n * MiB);
    await receivePart(context, id, { n, bytes: piece.length, sha256: sha256Of(piece) }, Readable.from([piece]));
  }
}

/** A body that waits `ms` before it sends `bytes`. */
function slowBody(bytes, ms) {
  return Readable.from(
    (async function* () {
      await new Promise((resolve) => setTimeout(resolve, ms));
      yield bytes;
    })(),
  );
}

/** A spooled session of `bytes` (an MP3) in parts of 1 MiB, its record in the store. */
function spoolSession(store, bytes) {
  const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
  return createSession(store, { file, mode: 'spool', partBytes: MiB, principal: 'account:a', now: Date.now() });
}

/** A body that sends nothing until `finish`; `reading` settles once it is read (its attempt's reservation is made). */
function gatedBody() {
  let begun;
  const reading = new Promise((resolve) => (begun = resolve));
  const body = new Readable({ read: () => begun() });
  const finish = (bytes) => {
    body.push(bytes);
    body.push(null);
  };
  return { body, reading, finish };
}

/**
 * Holds every `fs.close` of the process (the descriptors of `fs` streams) from `hold` until `let`: a stream settles
 * before its descriptor is closed, and this makes that window as long as a test needs. `asked(n)`: once n closes are
 * held.
 */
function gateCloses() {
  const real = fs.close;
  const held = [];
  const waiters = [];
  let holding = false;
  const wake = () => waiters.filter((waiter) => held.length >= waiter.n).forEach((waiter) => waiter.resolve());
  fs.close = (fd, callback) => {
    if (!holding) return real(fd, callback);
    held.push(() => real(fd, callback));
    wake();
  };
  const let_ = () => {
    holding = false;
    held.splice(0).forEach((close) => close());
  };
  return {
    hold: () => void (holding = true),
    asked: (n) => new Promise((resolve) => (waiters.push({ n, resolve }), wake())),
    let: let_,
    restore() {
      let_();
      fs.close = real;
    },
  };
}

const outcomeOf = (promise) =>
  promise.then(
    () => 'ok',
    () => 'failed',
  );

/** Whether a promise is still pending after a while (it waits for something the test holds). */
const stillPending = async (promise) => (await Promise.race([promise, sleep(200).then(() => 'pending')])) === 'pending';

/** A seeded pseudo-random number generator (mulberry32): the same interleavings on every run. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The bytes a folder takes on disk, with the files that readers hold open after they were unlinked. */
async function bytesOnDisk(dir, handles) {
  let total = 0;
  for (const name of await readdir(dir).catch(() => [])) {
    total += (await stat(path.join(dir, name)).catch(() => ({ size: 0 }))).size;
  }
  for (const handle of handles) {
    const held = await handle.stat();
    if (held.nlink === 0) total += held.size;
  }
  return total;
}

/**
 * One session's spool folder driven at random: attempts (some with other bytes) that record their part when it is
 * the next, completions that hold the parts open, prunes, removals and rollbacks by another process.
 */
function spoolWorld(store, site, id, bytes) {
  const partBytes = 64;
  const count = Math.ceil(bytes.length / partBytes);
  const budget = bytes.length + 2 * partBytes;
  const dir = path.join(site.scratchDir, id);
  const holds = [];
  const record = async () => readSession(store, id);
  const pieceOf = (n) => bytes.subarray((n - 1) * partBytes, n * partBytes);

  async function attempt(random) {
    const n = 1 + Math.floor(random() * count);
    const piece = random() < 0.1 ? Buffer.alloc(pieceOf(n).length, 7) : pieceOf(n);
    const part = { n, bytes: piece.length, sha256: sha256Of(pieceOf(n)) };
    const current = await record();
    const spooled = await spoolPart(site, current.value, part, Readable.from([piece]), budget);
    if (current.value.parts.length === n - 1)
      await updateSession(store, current, { parts: [...current.value.parts, part] }, Date.now());
    spooled.release();
  }
  async function hold() {
    const current = await record();
    const release = await holdSpooled(site, current.value);
    const handles = [];
    for (const part of current.value.parts) handles.push(await open(path.join(dir, `${part.n}.${part.sha256}.part`)));
    holds.push({ release, handles });
  }
  async function letGo(random) {
    const [held] = holds.splice(Math.floor(random() * holds.length), 1);
    if (!held) return;
    for (const handle of held.handles) await handle.close();
    held.release();
  }
  async function rollback(random) {
    const current = await record();
    const kept = current.value.parts.slice(0, Math.floor(random() * (current.value.parts.length + 1)));
    await updateSession(store, current, { parts: kept }, Date.now());
  }
  const ops = [
    attempt,
    attempt,
    attempt,
    hold,
    letGo,
    () => pruneSpool(site, id),
    () => removeSpool(site, id),
    rollback,
  ];
  return {
    budget,
    anyOp: (random) => {
      const op = ops[Math.floor(random() * ops.length)];
      return () => op(random);
    },
    charge: () => pruneSpool(site, id).then(() => chargedBytes(site, id)),
    async letAllGo() {
      while (holds.length > 0) await letGo(() => 0);
    },
    async assertInvariant() {
      const charged = await this.charge(); // in the folder's turn: every queued step has ended
      const onDisk = await bytesOnDisk(
        dir,
        holds.flatMap((held) => held.handles),
      );
      assert.ok(charged >= onDisk, `charged ${charged} < on disk ${onDisk}`);
      assert.ok(charged <= budget, `charged ${charged} > budget ${budget}`);
    },
  };
}

describe('upload races and recoveries', { timeout: 120_000 }, () => {
  let t;
  let store;
  before(async () => (t = await startUploadApi()));
  after(async () => t.close());
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store);
  });

  const contextOf = (site, principal = 'account:a') => ({
    site,
    settings: { partBytes: MiB, verifyExisting: false, now: Date.now },
    bodies: new BodyBudget(),
    principal,
    purpose: 'sources',
  });

  test('two attempts at one spooled part: the one the record keeps is the one completion reads', async () => {
    const site = { id: 'acme', store: withoutMultipart(store), settings: SETTINGS, scratchDir: t.scratch };
    const bytes = mp3Bytes(1.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const made = await createSession(store, {
      file,
      mode: 'spool',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    const id = made.value.id;
    const good = bytes.subarray(0, MiB);
    const other = mp3Bytes(MiB);
    const part = (piece) => ({ n: 1, bytes: piece.length, sha256: sha256Of(piece) });
    const slow = receivePart(contextOf(site), id, part(other), slowBody(other, 300)); // reads the record first
    await new Promise((resolve) => setTimeout(resolve, 50));
    await receivePart(contextOf(site), id, part(good), Readable.from([good]));
    await assert.rejects(slow, { code: 'UPLOAD_CONFLICT' });
    const last = bytes.subarray(MiB);
    await receivePart(contextOf(site), id, { n: 2, bytes: last.length, sha256: sha256Of(last) }, Readable.from([last]));
    const left = (await readdir(path.join(t.scratch, id))).sort();
    const kept = [`1.${sha256Of(good)}.part`, `2.${sha256Of(last)}.part`].sort();
    assert.deepEqual(left, kept, 'the next count removed what the losing attempt left');
    assert.deepEqual(await completeUpload(contextOf(site), id), { status: 'present', created: true });
  });

  test('a completion that died after the object was written completes on a process without the parts', async () => {
    const plain = withoutMultipart(store);
    t.use(plain);
    const file = await localFile(t.scratch, 'died.mp3', mp3Bytes(2.5 * MiB));
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    let parts = 0;
    await assert.rejects(
      uploadFile(
        t.client(t.ownerKey, { onPart: () => (++parts === 3 ? injectCompletionFault(store, id) : null) }),
        file,
      ),
    );
    store.clearFaults();
    assert.equal((await store.head(`media/${file.sha256}.mp3`)).status, 'ok', 'the object was written');
    t.use(plain, SETTINGS, await mkdtemp(path.join(os.tmpdir(), 'foliwake-empty-scratch-')));
    const again = await request(t, `${href}/complete`, { method: 'POST' });
    assert.equal(again.status, 200, await again.text());
    assert.equal((await (await request(t, href)).json()).state, 'complete');
  });

  test('a stored object of the right size and format but other bytes gets no receipt', async () => {
    const real = mp3Bytes(4000);
    const impostor = mp3Bytes(4000);
    await putImmutable(store, `media/${sha256Of(real)}.mp3`, impostor);
    const { body } = await batch(t, [{ sha256: sha256Of(real), bytes: real.length, ext: 'mp3' }]);
    assert.equal(body.objects[0].code, 'FILE_STORED_DIFFERENT');
    assert.equal((await store.get(`file-facts/v1/${sha256Of(real)}.json`)).status, 'missing');
  });

  test('a part repeated after the site stopped taking the kind is refused', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const { href } = (await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }])).body.objects[0]
      .upload;
    const first = bytes.subarray(0, MiB);
    const send = () =>
      request(t, `${href}/parts/1`, { method: 'PUT', headers: { 'x-part-sha256': sha256Of(first) }, body: first });
    assert.equal((await send()).status, 200);
    t.use(store, resolveDataSettings({ files: { limits: { audio: { maxBytes: MiB } } } }));
    const repeated = await send();
    assert.equal(repeated.status, 422);
    assert.equal((await repeated.json()).error.code, 'CONTENT_DATA_TOO_LARGE');
  });

  test('the same file declared again with another size gets a new session', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const sha256 = sha256Of(bytes);
    const first = (await batch(t, [{ sha256, bytes: bytes.length, ext: 'mp3' }])).body.objects[0].upload;
    const second = (await batch(t, [{ sha256, bytes: bytes.length + 1, ext: 'mp3' }])).body.objects[0].upload;
    assert.notEqual(second.href, first.href);
    assert.equal((await (await request(t, first.href)).json()).state, 'aborted');
  });

  test('a client between processes that lose each other spooled parts stops instead of looping', async () => {
    const plain = withoutMultipart(store);
    const scratches = [t.scratch, await mkdtemp(path.join(os.tmpdir(), 'foliwake-flip-scratch-'))];
    let flips = 0;
    t.state.site = null;
    const original = t.use.bind(t);
    original(plain);
    const site = t.state.site;
    Object.defineProperty(t.state, 'site', {
      configurable: true,
      get: () => ({ ...site, scratchDir: scratches[flips++ % 2] }),
    });
    try {
      const file = await localFile(t.scratch, 'flip.mp3', mp3Bytes(3.5 * MiB));
      await assert.rejects(uploadFile(t.client(), file), { code: 'UPLOAD_NO_PROGRESS' });
    } finally {
      delete t.state.site;
      original(store);
    }
  });

  test('a file stored by another upload between the first look and the claim answers present', async () => {
    const file = await localFile(t.scratch, 'meanwhile.mp3', mp3Bytes(2.5 * MiB));
    await uploadFile(t.client(), file);
    let stale = true;
    // The first look at the object comes before the other upload stored it.
    const head = async (key) => {
      if (!key.startsWith('media/') || !stale) return store.head(key);
      stale = false;
      return { status: 'missing' };
    };
    const lagging = { ...store, head };
    const context = contextOf({ id: 'acme', store: lagging, settings: SETTINGS, scratchDir: t.scratch }, 'account:b');
    const links = { single: () => 'single', session: (id) => `session/${id}` };
    const { objects } = await answerBatch(context, links, [{ sha256: file.sha256, bytes: file.bytes, ext: 'mp3' }]);
    assert.deepEqual(objects, [{ sha256: file.sha256, status: 'present' }]);
  });

  test("another principal cannot use a session's address", async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const { href } = (await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }])).body.objects[0]
      .upload;
    for (const [method, route] of [
      ['GET', href],
      ['POST', `${href}/complete`],
      ['DELETE', href],
    ]) {
      const answer = await request(t, route, { method, token: t.authorKey });
      assert.equal(answer.status, 404, `${method} ${route}`);
    }
    assert.equal((await (await request(t, href)).json()).state, 'open');
  });

  test('a large file declared again small ends the own session', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const sha256 = sha256Of(bytes);
    const large = (await batch(t, [{ sha256, bytes: bytes.length, ext: 'mp3' }])).body.objects[0].upload;
    const small = (await batch(t, [{ sha256, bytes: 1000, ext: 'mp3' }])).body.objects[0].upload;
    assert.equal(small.method, 'PUT');
    assert.equal((await (await request(t, large.href)).json()).state, 'aborted');
  });

  test('a session record that is not one this engine wrote is never used', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const { href } = (await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }])).body.objects[0]
      .upload;
    const id = href.split('/').pop();
    const found = await store.get(`uploads/${id}.json`);
    const tampered = { ...JSON.parse(found.body), id: '../../escape' };
    await store.putIfMatch(`uploads/${id}.json`, Buffer.from(JSON.stringify(tampered)), found.token);
    assert.equal((await request(t, href)).status, 500);
  });

  test("a file stored while the site's storage changed is not answered as stored", async () => {
    t.state.site = { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch, changed: async () => 'storage' };
    const bytes = mp3Bytes(1000);
    const response = await request(t, `${sha256Of(bytes)}.mp3`, { method: 'PUT', body: bytes });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'STORAGE_MOVED');
  });

  test('two completions of one multipart session at once both answer present', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const site = { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch };
    const made = await createSession(store, {
      file,
      mode: 'multipart',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    await sendParts(contextOf(site), made.value.id, bytes);
    const both = await Promise.all([
      completeUpload(contextOf(site), made.value.id),
      completeUpload(contextOf(site), made.value.id),
    ]);
    assert.deepEqual(
      both.map((each) => each.status),
      ['present', 'present'],
    );
    assert.equal(store.openUploads(), 0);
  });

  test('another object under the key at completion refuses the session and drops its store upload', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const site = { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch };
    const made = await createSession(store, {
      file,
      mode: 'multipart',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    await sendParts(contextOf(site), made.value.id, bytes);
    await putImmutable(store, file.key, mp3Bytes(bytes.length)); // same size, other bytes
    await assert.rejects(completeUpload(contextOf(site), made.value.id), { code: 'FILE_STORED_DIFFERENT' });
    assert.equal(JSON.parse((await store.get(`uploads/${made.value.id}.json`)).body).state, 'refused');
    assert.equal(store.openUploads(), 0);
  });

  test('a session record whose size does not fit its parts is never used', async () => {
    const file = await localFile(t.scratch, 'resized.mp3', mp3Bytes(2.5 * MiB));
    await assert.rejects(
      uploadFile(t.client(t.ownerKey, { onPart: (n) => (n === 3 ? Promise.reject(new Error('stop')) : null) }), file),
    );
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    const found = await store.get(`uploads/${id}.json`);
    const resized = { ...JSON.parse(found.body), bytes: file.bytes + 1 };
    await store.putIfMatch(`uploads/${id}.json`, Buffer.from(JSON.stringify(resized)), found.token);
    assert.equal((await request(t, href)).status, 500);
  });

  test('attempts at one spooled part share a bounded scratch space', async () => {
    const site = { id: 'acme', store: withoutMultipart(store), settings: SETTINGS, scratchDir: t.scratch };
    const bytes = mp3Bytes(1.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const made = await createSession(store, {
      file,
      mode: 'spool',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    const attempt = () => {
      const piece = mp3Bytes(MiB);
      return receivePart(
        contextOf(site),
        made.value.id,
        { n: 1, bytes: MiB, sha256: sha256Of(piece) },
        slowBody(piece, 200),
      );
    };
    const outcomes = await Promise.allSettled([attempt(), attempt(), attempt(), attempt()]);
    const codes = outcomes.map((each) => (each.status === 'fulfilled' ? 'ok' : each.reason.code));
    assert.ok(codes.includes('SPOOL_FULL'), codes.join(' '));
  });

  test('pruning never removes a part whose attempt has not written the record yet', async () => {
    const plain = withoutMultipart(store);
    const site = { id: 'acme', store: plain, settings: SETTINGS, scratchDir: t.scratch };
    const made = await spoolSession(plain, mp3Bytes(2.5 * MiB));
    const piece = mp3Bytes(MiB);
    const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
    const spooled = await spoolPart(site, made.value, part, Readable.from([piece]), 10 * MiB);
    const dir = path.join(t.scratch, made.value.id);
    await pruneSpool(site, made.value.id);
    assert.deepEqual(await readdir(dir), [`1.${part.sha256}.part`], 'in use: kept');
    spooled.release(); // the attempt lost: the record never named the part
    await pruneSpool(site, made.value.id);
    assert.deepEqual(await readdir(dir), []);
  });

  test('a batch that finds a file present while the storage changed is not answered', async () => {
    const file = await localFile(t.scratch, 'moved.mp3', mp3Bytes(1000));
    await uploadFile(t.client(), file);
    t.state.site = { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch, changed: async () => 'storage' };
    const { status, body } = await batch(t, [file]);
    assert.equal(status, 503);
    assert.equal(body.error.code, 'STORAGE_MOVED');
  });

  test('a session record marked complete without its parts is never used', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const { href } = (await batch(t, [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }])).body.objects[0]
      .upload;
    const id = href.split('/').pop();
    const found = await store.get(`uploads/${id}.json`);
    const marked = { ...JSON.parse(found.body), state: 'complete' };
    await store.putIfMatch(`uploads/${id}.json`, Buffer.from(JSON.stringify(marked)), found.token);
    assert.equal((await request(t, `${href}/complete`, { method: 'POST' })).status, 500);
  });

  test('a claim that names another file is never followed', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const sha256 = sha256Of(bytes);
    await batch(t, [{ sha256, bytes: bytes.length, ext: 'mp3' }]);
    const key = `uploads/claims/${sha256}.mp3.json`;
    const found = await store.get(key);
    const other = { ...JSON.parse(found.body), sha256: 'b'.repeat(64) };
    await store.putIfMatch(key, Buffer.from(JSON.stringify(other)), found.token);
    assert.equal((await batch(t, [{ sha256, bytes: bytes.length, ext: 'mp3' }])).status, 500);
  });

  test('a file that needs more than 5000 parts is refused before any byte', async () => {
    const ceilings = { maxReleaseBytes: 1024 * MiB, maxBytes: { audio: 8 * 1024 * MiB } };
    t.use(store, resolveDataSettings({ files: { limits: { audio: { maxBytes: 8 * 1024 * MiB } } } }, ceilings));
    const { body } = await batch(t, [{ sha256: 'c'.repeat(64), bytes: 5001 * MiB, ext: 'mp3' }]);
    assert.equal(body.objects[0].code, 'FILE_TOO_MANY_PARTS');
  });

  for (const travel of ['multipart', 'spool']) {
    test(`a file the site no longer takes is refused at completion and its session ends (${travel})`, async () => {
      const used = travel === 'spool' ? withoutMultipart(store) : store;
      t.use(used);
      const file = await localFile(t.scratch, `limit-${travel}.mp3`, mp3Bytes(3.5 * MiB));
      await assert.rejects(uploadFile(t.client(t.ownerKey, { onPart: (n) => (n === 4 ? stop() : null) }), file));
      const { href } = (await batch(t, [file])).body.objects[0].upload;
      t.use(used, resolveDataSettings({ files: { limits: { audio: { maxBytes: 3 * MiB } } } }));
      const refused = await request(t, `${href}/complete`, { method: 'POST' });
      assert.equal(refused.status, 422);
      assert.equal((await (await request(t, href)).json()).state, 'refused');
      assert.equal(store.openUploads(), 0);
      t.use(used);
      assert.notEqual((await batch(t, [file])).body.objects[0].upload.href, href, 'a new session begins');
    });
  }

  test('a completion that finds the session completed meanwhile answers present', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const site = { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch };
    const made = await createSession(store, {
      file,
      mode: 'multipart',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    await sendParts(contextOf(site), made.value.id, bytes);
    let first = true;
    // The first look finds no object; meanwhile another request completes the session.
    const head = async (key) => {
      if (!key.startsWith('media/') || !first) return store.head(key);
      first = false;
      await completeUpload(contextOf(site), made.value.id);
      return { status: 'missing' };
    };
    const lagging = contextOf({ ...site, store: { ...store, head } });
    assert.deepEqual(await completeUpload(lagging, made.value.id), { status: 'present', created: false });
  });

  test('a completed session whose object is gone answers UPLOAD_OBJECT_MISSING', async () => {
    const file = await localFile(t.scratch, 'gone.mp3', mp3Bytes(2.5 * MiB));
    await uploadFile(t.client(), file);
    const { body } = await store.get(`uploads/claims/${file.sha256}.mp3.json`);
    const id = JSON.parse(body).session;
    const empty = createMemoryStore(); // the same records, without the object
    for (const key of [`uploads/${id}.json`, `uploads/claims/${file.sha256}.mp3.json`]) {
      await empty.putCreateOnly(key, (await store.get(key)).body);
    }
    t.use(empty);
    const answer = await request(t, `${t.api.base}/api/sites/acme/files/uploads/${id}/complete`, { method: 'POST' });
    assert.equal(answer.status, 409);
    assert.equal((await answer.json()).error.code, 'UPLOAD_OBJECT_MISSING');
  });

  test('a session out of store part numbers ends, and the next batch check begins a new one', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const sha256 = sha256Of(bytes);
    const { href } = (await batch(t, [{ sha256, bytes: bytes.length, ext: 'mp3' }])).body.objects[0].upload;
    const first = bytes.subarray(0, MiB);
    await request(t, `${href}/parts/1`, { method: 'PUT', headers: { 'x-part-sha256': sha256Of(first) }, body: first });
    const id = href.split('/').pop();
    const found = await store.get(`uploads/${id}.json`);
    const used = { ...JSON.parse(found.body), storePartsUsed: 10_000 };
    await store.putIfMatch(`uploads/${id}.json`, Buffer.from(JSON.stringify(used)), found.token);
    const second = bytes.subarray(MiB, 2 * MiB);
    const answer = await request(t, `${href}/parts/2`, {
      method: 'PUT',
      headers: { 'x-part-sha256': sha256Of(second) },
      body: second,
    });
    assert.equal(answer.status, 410);
    assert.equal((await (await request(t, href)).json()).state, 'aborted');
    assert.equal(store.openUploads(), 0);
    const next = (await batch(t, [{ sha256, bytes: bytes.length, ext: 'mp3' }])).body.objects[0].upload;
    assert.notEqual(next.href, href);
  });

  test('a retry that finds the file stored ends the session whose completion was not recorded', async () => {
    const plain = withoutMultipart(store);
    t.use(plain);
    const file = await localFile(t.scratch, 'unrecorded.mp3', mp3Bytes(2.5 * MiB));
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    const failRecord = () => injectCompletionFault(store, id);
    await assert.rejects(uploadFile(t.client(t.ownerKey, { onPart: (n) => (n === 3 ? failRecord() : null) }), file));
    store.clearFaults();
    assert.equal((await store.head(`media/${file.sha256}.mp3`)).status, 'ok', 'the object was written');
    assert.deepEqual(await uploadFile(t.client(), file), { status: 'present', sent: 0 });
    assert.notEqual((await (await request(t, href)).json()).state, 'open');
    assert.ok(!(await readdir(t.scratch)).includes(id), 'its spooled parts are gone');
  });

  test('sweeps go through every scratch folder in turn, more than one sweep holds', async () => {
    const scratchDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-sweep-turns-'));
    const ids = Array.from({ length: 60 }, (_, index) => `up_${index.toString(16).padStart(32, '0')}`);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const id of ids) {
      await mkdir(path.join(scratchDir, id));
      await utimes(path.join(scratchDir, id), old, old);
    }
    const ended = new Set(ids.slice(55)); // the last five in the sorted list ended
    const site = { id: 'acme', store, settings: SETTINGS, scratchDir };
    const stillNeeded = async (id) => !ended.has(id);
    const next = await sweepScratch(site, stillNeeded, Date.now(), 0);
    assert.equal((await readdir(scratchDir)).length, 60, 'the first sweep saw only the first fifty');
    await sweepScratch(site, stillNeeded, Date.now(), next);
    assert.equal((await readdir(scratchDir)).length, 55);
  });

  test('a spooled completion whose parts another completion removed answers present', async () => {
    const plain = withoutMultipart(store);
    const bytes = mp3Bytes(2.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const site = { id: 'acme', store: plain, settings: SETTINGS, scratchDir: t.scratch };
    const made = await createSession(store, {
      file,
      mode: 'spool',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    const id = made.value.id;
    await sendParts(contextOf(site), id, bytes);
    let reads = 0;
    // The second read of the session (A's, before it reads the parts) lets B complete it all first; A goes on with
    // the record it read: open, its parts gone.
    const get = async (key) => {
      const found = await store.get(key);
      if (key === `uploads/${id}.json` && ++reads === 2) await completeUpload(contextOf(site), id);
      return found;
    };
    const slow = contextOf({ ...site, store: { ...plain, get } });
    assert.deepEqual(await completeUpload(slow, id), { status: 'present', created: false });
  });

  test('a whole-checked file never takes more scratch than a whole check reads (64 MiB)', async () => {
    const declared = { sha256: 'f'.repeat(64), bytes: 40 * MiB, ext: 'geojson' };
    const file = declare(SETTINGS, declared).file;
    const plain = withoutMultipart(store);
    const now = Date.now();
    const made = await createSession(plain, { file, mode: 'spool', partBytes: 16 * MiB, principal: 'account:a', now });
    assert.equal(spoolBudgetOf(made.value, true), 64 * MiB);
    assert.equal(spoolBudgetOf(made.value, false), 72 * MiB);
    const [site] = await twoProcesses(plain);
    const budget = spoolBudgetOf(made.value, true);
    const reserve = (n, bytes, i) => {
      const gate = gatedBody();
      const part = { n, bytes, sha256: String(i).repeat(64) };
      return { gate, spooled: spoolPart(site, made.value, part, gate.body, budget) };
    };
    // Four attempts at a 16 MiB part reserve 64 MiB: one more 8 MiB part would pass 64 MiB, and is refused.
    const open = [1, 2, 3, 4].map((i) => reserve(1, 16 * MiB, i));
    for (const attempt of open) await attempt.gate.reading;
    await assert.rejects(reserve(3, 8 * MiB, 5).spooled, (error) => error.constructor.name === 'SpoolFull');
    assert.equal(chargedBytes(site, made.value.id), 64 * MiB);
    const stopped = open.map((attempt) =>
      assert.rejects(attempt.spooled, (error) => error.constructor.name === 'SpoolRemoved'),
    );
    await removeSpool(site, made.value.id); // stops the four
    await Promise.all(stopped);
  });

  test('two attempts at one multipart part: own store parts, the record keeps one, the object is right', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const site = { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch };
    const made = await createSession(store, {
      file,
      mode: 'multipart',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    const id = made.value.id;
    const good = bytes.subarray(0, MiB);
    const other = mp3Bytes(MiB);
    const part = (piece) => ({ n: 1, bytes: piece.length, sha256: sha256Of(piece) });
    const slow = receivePart(contextOf(site), id, part(other), slowBody(other, 300)); // reserves first, sends late
    await new Promise((resolve) => setTimeout(resolve, 50));
    await receivePart(contextOf(site), id, part(good), Readable.from([good]));
    await assert.rejects(slow, { code: 'UPLOAD_CONFLICT' });
    const record = JSON.parse((await store.get(`uploads/${id}.json`)).body);
    assert.equal(record.parts[0].sha256, sha256Of(good));
    assert.equal(record.storePartsUsed, 2, 'each attempt reserved its own store part');
    assert.equal(record.hash.bytes, MiB);
    await sendPartsFrom(contextOf(site), id, bytes, 2);
    assert.deepEqual(await completeUpload(contextOf(site), id), { status: 'present', created: true });
    assert.equal(sha256Of((await store.get(file.key)).body), file.sha256);
  });

  test('a completion that died after the object, a batch retry, then the completion again: present', async () => {
    const file = await localFile(t.scratch, 'again.mp3', mp3Bytes(2.5 * MiB));
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    await assert.rejects(
      uploadFile(t.client(t.ownerKey, { onPart: (n) => (n === 3 ? injectCompletionFault(store, id) : null) }), file),
    );
    store.clearFaults();
    assert.equal((await batch(t, [file])).body.objects[0].status, 'present');
    const again = await request(t, `${href}/complete`, { method: 'POST' });
    assert.equal(again.status, 200, await again.text());
    assert.equal((await (await request(t, href)).json()).state, 'complete');
  });

  test('a status request where the parts are missing records a stored file complete, not rolled back', async () => {
    const plain = withoutMultipart(store);
    t.use(plain);
    const file = await localFile(t.scratch, 'status.mp3', mp3Bytes(2.5 * MiB));
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    await assert.rejects(
      uploadFile(t.client(t.ownerKey, { onPart: (n) => (n === 3 ? injectCompletionFault(store, id) : null) }), file),
    );
    store.clearFaults();
    t.use(plain, SETTINGS, await mkdtemp(path.join(os.tmpdir(), 'foliwake-status-scratch-')));
    assert.equal((await (await request(t, href)).json()).state, 'complete');
    const again = await request(t, `${href}/complete`, { method: 'POST' });
    assert.equal(again.status, 200, await again.text());
  });

  async function completeOverRollback(withBatchCheck) {
    const plain = withoutMultipart(store);
    const bytes = mp3Bytes(2.5 * MiB);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const site = { id: 'acme', store: plain, settings: SETTINGS, scratchDir: t.scratch };
    const made = await createSession(store, {
      file,
      mode: 'spool',
      partBytes: MiB,
      principal: 'account:a',
      now: Date.now(),
    });
    const id = made.value.id;
    assert.ok(await writeClaim(store, file, id, null));
    await sendParts(contextOf(site), id, bytes);
    const elsewhere = { ...site, scratchDir: await mkdtemp(path.join(os.tmpdir(), 'foliwake-rollback-scratch-')) };
    // While A writes the object, a status request on a process without the parts rolls the record back.
    // While A writes the object, a status request on a process without the parts rolls the record back; once the
    // object is there, a batch check of the same caller finds the file stored and ends the shortened session.
    const putStreamCreateOnly = async (key, body, options) => {
      await openSessionOf(contextOf(elsewhere), id).catch(() => {});
      const written = await plain.putStreamCreateOnly(key, body, options);
      if (withBatchCheck) await endUnfinished(contextOf(site), file);
      return written;
    };
    const writing = contextOf({ ...site, store: { ...plain, putStreamCreateOnly } });
    assert.deepEqual(await completeUpload(writing, id), { status: 'present', created: true });
    const record = JSON.parse((await store.get(`uploads/${id}.json`)).body);
    assert.equal(record.state, 'complete');
    assert.equal(record.parts.length, 3);
    assert.equal(record.outcome, undefined);
    assert.deepEqual(await completeUpload(contextOf(site), id), { status: 'present', created: false });
  }

  test('a completion that stores the file while another process rolls the session back still records it', () =>
    completeOverRollback(false));

  test('... and also when a batch check ends the rolled-back session before the completion records it', () =>
    completeOverRollback(true));

  // A store upload removed under a session (a bucket rule) after part `at`: the next part or the completion ends it.
  async function uploadWithUploadRemovedAfter(at, name) {
    const bytes = mp3Bytes(3.5 * MiB);
    const file = await localFile(t.scratch, name, bytes);
    const removeUpload = async () => {
      const claim = JSON.parse((await store.get(`uploads/claims/${file.sha256}.mp3.json`)).body);
      const session = JSON.parse((await store.get(`uploads/${claim.session}.json`)).body);
      await store.abortMultipart(session.key, session.storeUploadId);
      return claim.session;
    };
    let removed = null;
    const onPart = async (n) => {
      if (n === at && removed === null) removed = await removeUpload();
    };
    const done = await uploadFile(t.client(t.ownerKey, { onPart }), file);
    assert.equal(done.status, 'present');
    const sentBefore = Math.min(at * MiB, bytes.length);
    assert.equal(done.sent, sentBefore + bytes.length, 'every byte the server took, in both sessions');
    assert.equal(sha256Of((await store.get(`media/${file.sha256}.mp3`)).body), file.sha256);
    const ended = JSON.parse((await store.get(`uploads/${removed}.json`)).body);
    assert.deepEqual([ended.state, ended.outcome.code], ['aborted', 'UPLOAD_GONE']);
  }

  test('a store upload removed under a session (a bucket rule) ends it at the next part; a new one begins', () =>
    uploadWithUploadRemovedAfter(2, 'lifecycle-part.mp3'));

  test('a store upload removed under a session (a bucket rule) ends it at completion; a new one begins', () =>
    uploadWithUploadRemovedAfter(4, 'lifecycle-complete.mp3'));

  test('a store whose multipart completion is not create-only takes no file over 100 MiB', async () => {
    const ceilings = { maxReleaseBytes: 1024 * MiB, maxBytes: { audio: 400 * MiB } };
    const settings = resolveDataSettings({ files: { limits: { audio: { maxBytes: 400 * MiB } } } }, ceilings);
    t.use({ ...store, multipartCreateOnly: async () => false }, settings);
    const { body } = await batch(t, [
      { sha256: 'a'.repeat(64), bytes: 150 * MiB, ext: 'mp3' },
      { sha256: 'b'.repeat(64), bytes: 50 * MiB, ext: 'mp3' },
    ]);
    assert.equal(body.objects[0].code, 'FILE_STORE_FALLBACK_LIMIT');
    assert.equal(body.objects[1].status, 'missing');
  });

  // Two server processes of one site: one store, a scratch folder of its own each.
  async function twoProcesses(used) {
    const scratchOf = () => mkdtemp(path.join(os.tmpdir(), 'foliwake-process-'));
    const siteOf = async () => ({ id: 'acme', store: used, settings: SETTINGS, scratchDir: await scratchOf() });
    return [await siteOf(), await siteOf()];
  }

  test("two processes on one session roll it back to what each holds, never removing each other's parts", async () => {
    const plain = withoutMultipart(store);
    const bytes = mp3Bytes(2.5 * MiB);
    const id = (await spoolSession(plain, bytes)).value.id;
    const [a, b] = await twoProcesses(plain);
    const filesIn = async (site) => (await readdir(path.join(site.scratchDir, id))).sort();
    await sendParts(contextOf(a), id, bytes.subarray(0, 2 * MiB));
    const atA = await filesIn(a);
    assert.equal((await openSessionOf(contextOf(b), id)).value.parts.length, 0, 'B holds nothing: back to part 1');
    assert.deepEqual(await filesIn(a), atA);
    await sendParts(contextOf(b), id, bytes);
    const atB = await filesIn(b);
    assert.equal((await openSessionOf(contextOf(a), id)).value.parts.length, 2, 'A holds parts 1 and 2');
    assert.deepEqual(await filesIn(b), atB);
    await sendPartsFrom(contextOf(a), id, bytes, 3);
    assert.deepEqual(await completeUpload(contextOf(a), id), { status: 'present', created: true });
    assert.deepEqual(await filesIn(b), atB, "B's folder is B's to sweep");
  });

  test('each process holds a session to its own scratch budget', async () => {
    const plain = withoutMultipart(store);
    const made = await spoolSession(plain, mp3Bytes(1.5 * MiB));
    const budget = spoolBudgetOf(made.value, false); // 3.5 MiB: three attempts of 1 MiB, not four
    const [a, b] = await twoProcesses(plain);
    const begin = (site) => {
      const piece = mp3Bytes(MiB);
      const gate = gatedBody();
      const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
      return { piece, gate, spooled: spoolPart(site, made.value, part, gate.body, budget) };
    };
    const attempts = [begin(a), begin(a), begin(a)];
    for (const attempt of attempts) await attempt.gate.reading;
    await assert.rejects(begin(a).spooled, (error) => error.constructor.name === 'SpoolFull');
    attempts.push(begin(b)); // the other process counts its own folder only
    await attempts[3].gate.reading;
    for (const attempt of attempts) attempt.gate.finish(attempt.piece);
    for (const attempt of attempts) (await attempt.spooled).release();
    assert.equal((await readdir(path.join(a.scratchDir, made.value.id))).length, 3);
  });

  test('a second attempt at the same bytes never replaces a part file a reader holds open', async () => {
    const plain = withoutMultipart(store);
    const made = await spoolSession(plain, mp3Bytes(2.5 * MiB));
    const [site] = await twoProcesses(plain);
    const piece = mp3Bytes(MiB);
    const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
    const begin = () => {
      const gate = gatedBody();
      return { gate, spooled: spoolPart(site, made.value, part, gate.body, 10 * MiB) };
    };
    const [first, second] = [begin(), begin()];
    await Promise.all([first.gate.reading, second.gate.reading]); // both reserved before either put its part in place
    first.gate.finish(piece);
    (await first.spooled).release();
    const file = path.join(site.scratchDir, made.value.id, `1.${part.sha256}.part`);
    const reader = await open(file, 'r'); // as a completion reading it
    try {
      const before = (await reader.stat()).ino;
      second.gate.finish(piece);
      (await second.spooled).release();
      assert.equal((await stat(file)).ino, before, 'the file the reader holds is still the part');
      assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)], 'the copy went');
      assert.ok(await updateSession(plain, made, { parts: [part] }, Date.now())); // the first attempt's record write
      assert.equal(await pruneSpool(site, made.value.id), MiB, 'what is counted is all the scratch it takes');
    } finally {
      await reader.close();
    }
  });

  test('a replay of a part this process holds keeps it, also when an attempt that wrote it lost', async () => {
    const plain = withoutMultipart(store);
    const made = await spoolSession(plain, mp3Bytes(2.5 * MiB)); // its record names no part: rolled back
    const [site] = await twoProcesses(plain);
    const piece = mp3Bytes(MiB);
    const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
    const losing = await spoolPart(site, made.value, part, Readable.from([piece]), 10 * MiB);
    const gate = gatedBody();
    const replay = spoolPart(site, made.value, part, gate.body, 10 * MiB); // finds the part held: checks the body
    await gate.reading;
    losing.release(); // the first attempt lost its record write
    await pruneSpool(site, made.value.id); // the next count: the record names no part 1, the replay uses it
    gate.finish(piece);
    const kept = await replay;
    const dir = path.join(site.scratchDir, made.value.id);
    assert.deepEqual(await readdir(dir), [`1.${part.sha256}.part`], "the replay's part is still there");
    kept.release();
  });

  test('after a rollback elsewhere, parts kept here are sent again without passing the scratch budget', async () => {
    const site = { id: 'acme', store, scratchDir: await mkdtemp(path.join(os.tmpdir(), 'foliwake-rolled-back-')) };
    const session = { id: 'up_' + '2'.repeat(32), parts: [] }; // its record is gone: nothing is named
    const pieces = [Buffer.alloc(16, 1), Buffer.alloc(16, 2), Buffer.alloc(8, 3)];
    const parts = pieces.map((piece, i) => ({ n: i + 1, bytes: piece.length, sha256: sha256Of(piece) }));
    const kept = [];
    for (const [i, part] of parts.entries())
      kept.push(await spoolPart(site, session, part, Readable.from([pieces[i]]), 40));
    for (const each of kept) each.release(); // rolled back to part 1 by another process
    // The folder charges the whole file (40 bytes), no room for one more byte: a part this folder holds is checked
    // against the body sent again and kept as it is, nothing is written or reserved.
    const other = Buffer.alloc(16, 9);
    await assert.rejects(
      spoolPart(site, session, parts[0], Readable.from([other]), 40),
      (error) => error.constructor.name === 'PartMismatch',
    );
    for (const [i, part] of parts.entries()) {
      (await spoolPart(site, session, part, Readable.from([pieces[i]]), 40)).release();
    }
    const dir = path.join(site.scratchDir, session.id);
    assert.deepEqual((await readdir(dir)).sort(), parts.map((part) => `${part.n}.${part.sha256}.part`).sort());
    assert.equal(chargedBytes(site, session.id), 40);
  });

  test('an attempt whose session folder this process removes while it writes stops', async () => {
    const plain = withoutMultipart(store);
    const made = await spoolSession(plain, mp3Bytes(2.5 * MiB));
    const [site] = await twoProcesses(plain);
    const piece = mp3Bytes(MiB);
    const gate = gatedBody();
    const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
    const writing = spoolPart(site, made.value, part, gate.body, 10 * MiB);
    await gate.reading; // its reservation is open and being written
    const stopped = assert.rejects(writing, (error) => error.constructor.name === 'SpoolRemoved');
    await removeSpool(site, made.value.id); // the session ended
    await stopped;
    assert.deepEqual(await readdir(site.scratchDir), [], 'nothing left, nothing made again');
  });

  test('an attempt whose reservation is removed before it opens it stops, and never makes it again', async () => {
    const plain = withoutMultipart(store);
    const made = await spoolSession(plain, mp3Bytes(2.5 * MiB));
    const [site] = await twoProcesses(plain);
    const piece = mp3Bytes(MiB);
    const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
    const writing = spoolPart(site, made.value, part, Readable.from([piece]), 10 * MiB);
    const removing = removeSpool(site, made.value.id); // its turn comes right after the reservation's
    await assert.rejects(writing, (error) => error.constructor.name === 'SpoolRemoved');
    await removing;
    assert.deepEqual(await readdir(site.scratchDir), [], 'nothing left, nothing made again');
  });

  const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

  // A process folder under `root` holding one session folder with one part, all of them `age` days old.
  async function processFolder(root, name, age, session = 'up_' + '5'.repeat(32)) {
    const dir = path.join(root, name, session);
    const part = path.join(dir, `1.${'a'.repeat(64)}.part`);
    await mkdir(dir, { recursive: true });
    await writeFile(part, 'bytes');
    for (const each of [part, dir, path.dirname(dir)]) await utimes(each, daysAgo(age), daysAgo(age));
    return dir;
  }

  test("expired session folders of other processes go one by one, and a process's folder only when empty", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-abandoned-'));
    await processFolder(root, `process-${'a'.repeat(16)}`, 9); // expired: removed, then its empty folder
    const recent = await processFolder(root, `process-${'b'.repeat(16)}`, 6); // its session may still be open
    const expired = await processFolder(root, `process-${'b'.repeat(16)}`, 9, 'up_' + '6'.repeat(32));
    await processFolder(root, 'elsewhere', 9); // not a process folder
    await removeAbandonedFolders(processScratchDir(root), Date.now());
    assert.deepEqual((await readdir(root)).sort(), ['elsewhere', `process-${'b'.repeat(16)}`]);
    assert.deepEqual(await readdir(path.dirname(recent)), [path.basename(recent)], `${path.basename(expired)} went`);
    await removeAbandonedFolders(path.join(root, 'not-a-process-folder'), Date.now() + 30 * 24 * 60 * 60 * 1000);
    assert.deepEqual((await readdir(root)).sort(), ['elsewhere', `process-${'b'.repeat(16)}`], 'other layouts: kept');
  });

  test('a process that writes a new session while another removes its expired ones keeps it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-abandoned-race-'));
    const old = await processFolder(root, `process-${'c'.repeat(16)}`, 9);
    const fresh = path.join(path.dirname(old), 'up_' + '7'.repeat(32));
    // Process A, idle for nine days, gets a new upload right after B found its only session folder expired.
    const beforeRemoving = async () => {
      await mkdir(fresh);
      await writeFile(path.join(fresh, `1.${'b'.repeat(64)}.part`), 'new');
    };
    await removeAbandonedFolders(processScratchDir(root), Date.now(), { beforeRemoving });
    assert.deepEqual(await readdir(path.dirname(old)), [path.basename(fresh)], 'the expired one went, the new stayed');
    assert.deepEqual(await readdir(fresh), [`1.${'b'.repeat(64)}.part`]);
  });

  test('a completion that pins its parts while a prune is paused after reading its state waits for it', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    let paused = null;
    const get = async (key) => {
      const found = await store.get(key);
      if (paused && key.startsWith('uploads/up_')) {
        paused.reached();
        await paused.gate;
      }
      return found;
    };
    const plain = { ...withoutMultipart(store), get };
    const made = await spoolSession(plain, bytes);
    const [site] = await twoProcesses(plain);
    const first = bytes.subarray(0, MiB);
    const part = { n: 1, bytes: MiB, sha256: sha256Of(first) };
    (await spoolPart(site, made.value, part, Readable.from([first]), 10 * MiB)).release();
    const recorded = await updateSession(plain, made, { parts: [part] }, Date.now());
    await updateSession(plain, recorded, { parts: [] }, Date.now()); // another process rolled it back
    let resume;
    let reached;
    const gate = new Promise((resolve) => (resume = resolve));
    paused = { gate, reached: () => reached() };
    const reading = new Promise((resolve) => (reached = resolve));
    const pruning = pruneSpool(site, made.value.id);
    await reading; // the prune read its pins and waits for the record
    paused = null;
    const holding = holdSpooled(site, recorded.value); // a completion with the record from before the rollback
    resume();
    assert.equal(await pruning, 0, 'the prune unlinked the part nothing pinned');
    await assert.rejects(holding, (error) => error.constructor.name === 'SpoolRemoved');
    assert.deepEqual(await readdir(path.join(site.scratchDir, made.value.id)), []);
  });

  test("a writer's reservation stays charged until its descriptor is closed, after its client went away", async () => {
    const plain = withoutMultipart(store);
    const made = await spoolSession(plain, mp3Bytes(2.5 * MiB));
    const [site] = await twoProcesses(plain);
    const piece = mp3Bytes(MiB);
    const part = { n: 1, bytes: MiB, sha256: sha256Of(piece) };
    const dir = path.join(site.scratchDir, made.value.id);
    const gate = gatedBody();
    const closes = gateCloses();
    closes.hold();
    try {
      const settled = outcomeOf(spoolPart(site, made.value, part, gate.body, 10 * MiB));
      await gate.reading;
      gate.body.destroy(new Error('the client went away'));
      await closes.asked(1); // the pipeline failed; the writer's descriptor is still open
      assert.equal(await stillPending(settled), true, 'the attempt waits for the close');
      assert.equal(chargedBytes(site, made.value.id), MiB);
      assert.equal((await readdir(dir)).length, 1, 'its reservation is still there');
      closes.let();
      assert.equal(await settled, 'failed');
      assert.equal(chargedBytes(site, made.value.id), 0);
      assert.deepEqual(await readdir(dir), []);
    } finally {
      closes.restore();
    }
  });

  test("a completion's pins stay until every file it read is closed, also when the store write failed", async () => {
    const plain = withoutMultipart(store);
    const bytes = mp3Bytes(2.5 * MiB);
    const made = await spoolSession(plain, bytes);
    const [site] = await twoProcesses(plain);
    await sendParts(contextOf(site), made.value.id, bytes);
    const closes = gateCloses();
    const putStreamCreateOnly = async (_key, body) => {
      await body.getReader().read(); // reads a little, then fails without cancelling
      closes.hold(); // from now on: the check's reading closed its files already, the store's reader not
      throw new Error('the store failed');
    };
    const failing = { ...site, store: { ...plain, putStreamCreateOnly } };
    try {
      const settled = outcomeOf(completeUpload(contextOf(failing), made.value.id));
      await closes.asked(1); // the store's reader is closing
      assert.equal(await stillPending(settled), true, 'the completion waits for the closes');
      const current = await readSession(plain, made.value.id);
      await updateSession(plain, current, { parts: [] }, Date.now()); // another process rolled it back
      assert.equal(await pruneSpool(site, made.value.id), bytes.length, 'pinned parts are kept and charged');
      closes.let();
      assert.equal(await settled, 'failed');
      assert.equal(await pruneSpool(site, made.value.id), 0, 'let go once closed');
    } finally {
      closes.restore();
    }
  });

  test('random interleavings keep every byte held charged, and the charge within the budget', async () => {
    const plain = withoutMultipart(store);
    const bytes = mp3Bytes(5 * 64 - 20);
    const file = declare(SETTINGS, { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' }).file;
    const now = Date.now();
    const made = await createSession(plain, { file, mode: 'spool', partBytes: 64, principal: 'account:a', now });
    const [site] = await twoProcesses(plain);
    const world = spoolWorld(plain, site, made.value.id, bytes);
    const random = seeded(20261214);
    for (let round = 0; round < 60; round++) {
      const ops = Array.from({ length: 1 + Math.floor(random() * 4) }, () => world.anyOp(random));
      const sample = world.charge().then((charged) => assert.ok(charged <= world.budget, `${charged} in flight`));
      await Promise.all([Promise.allSettled(ops.map((op) => op())), sample]); // a failed sample fails the test
      await world.assertInvariant();
    }
    await world.letAllGo();
    await world.assertInvariant();
  });

  test('two clients of one caller: one completes the session, the other then finds the file present', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const file = await localFile(t.scratch, 'same-caller.mp3', bytes);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let paused;
    const pausedAfterPart1 = new Promise((resolve) => (paused = resolve));
    const onPart = async (n) => {
      if (n !== 1) return;
      paused();
      await gate;
    };
    const first = uploadFile(t.client(t.ownerKey, { onPart }), file);
    await pausedAfterPart1;
    const second = await uploadFile(t.client(t.ownerKey), file); // resumes the same session and completes it
    release();
    const done = await first;
    assert.deepEqual([second.status, done.status], ['present', 'present']);
    assert.equal(done.sent, MiB, 'the first client sent part 1 only');
    assert.equal(sha256Of((await store.get(`media/${file.sha256}.mp3`)).body), file.sha256);
  });

  test('a batch body that is not JSON, or not sent as JSON, is refused with its own status', async () => {
    const post = (headers, body) => request(t, 'batch', { method: 'POST', headers, body });
    assert.equal((await post({ 'content-type': 'application/json' }, '{nope')).status, 400);
    assert.equal((await post({ 'content-type': 'text/plain' }, '{}')).status, 415);
    assert.equal((await post({ 'content-type': 'application/json' }, `"${'x'.repeat(600 * 1024)}"`)).status, 413);
  });
});

// The session's write to `complete` fails from now on: the object is written, the record is not.
function injectCompletionFault(store, id) {
  store.injectFault({ op: 'putIfMatch', key: `uploads/${id}.json`, when: 'before', kind: 'unavailable', times: 99 });
}
