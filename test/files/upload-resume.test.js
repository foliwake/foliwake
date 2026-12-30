// Uploads that stop and go on (file-layer §6.2 "Resume"; upload claims): a client killed after some parts resumes from
// the part the server expects, also on a new server process (the running hash lives in the session record); a second
// uploader of the same file waits and sends nothing; an idle session is taken over; two sessions that both reach
// completion leave one object; the spool path resumes on the server that holds the parts and starts over elsewhere.
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { uploadFile } from '../../dist/files/upload/client.js';
import { BodyBudget } from '../../dist/files/upload/body-budget.js';
import { completeUpload } from '../../dist/files/upload/complete.js';
import { declare } from '../../dist/files/upload/declared.js';
import { receivePart } from '../../dist/files/upload/parts.js';
import { createSession } from '../../dist/files/upload/sessions.js';
import { MiB, SETTINGS, batch, localFile, mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

class Killed extends Error {}

/** A client that dies after part `n`. */
const killedAfter = (t, n, token) =>
  t.client(token, {
    onPart: (part) => {
      if (part === n) throw new Killed(`killed after part ${n}`);
    },
  });

/** A memory store without the multipart members, as the filesystem store is. */
function withoutMultipart(store) {
  const { createMultipart, putPart, completeMultipartCreateOnly, abortMultipart, ...rest } = store;
  return rest;
}

describe('upload resume and concurrency', { timeout: 60_000 }, () => {
  let t;
  let store;
  let clock;
  before(async () => (t = await startUploadApi({ now: () => clock })));
  after(async () => t.close());
  beforeEach(() => {
    clock = Date.now();
    store = createMemoryStore();
    t.use(store);
  });

  test('kill and resume: the second run sends only the parts the server does not have', async () => {
    const file = await localFile(t.scratch, 'resume.mp3', mp3Bytes(5.5 * MiB));
    await assert.rejects(uploadFile(killedAfter(t, 2), file), Killed);
    assert.ok(!store.keys().some((key) => key.startsWith('media/')), 'nothing visible after a kill');
    const resumed = await uploadFile(t.client(), file);
    assert.deepEqual(resumed, { status: 'present', sent: file.bytes - 2 * MiB });
    assert.equal(store.openUploads(), 0);
  });

  test('resume without the server that took the first parts: the running hash is in the session record', async () => {
    const bytes = mp3Bytes(4.25 * MiB);
    const file = await localFile(t.scratch, 'restart.mp3', bytes);
    await assert.rejects(uploadFile(killedAfter(t, 3), file), Killed);
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    const record = JSON.parse((await store.get(`uploads/${id}.json`)).body);
    assert.equal(record.hash.bytes, 3 * MiB);
    // Another process: nothing but the store and a new context (no state of the routes or of this module).
    const context = {
      site: { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch },
      settings: { partBytes: MiB, verifyExisting: false, now: () => clock },
      bodies: new BodyBudget(),
      principal: record.principal,
      purpose: 'sources',
    };
    for (let n = 4; n <= 5; n++) {
      const piece = bytes.subarray((n - 1) * MiB, n * MiB);
      await receivePart(context, id, { n, bytes: piece.length, sha256: sha256Of(piece) }, Readable.from([piece]));
    }
    assert.deepEqual(await completeUpload(context, id), { status: 'present', created: true });
    assert.equal(sha256Of((await store.get(`media/${file.sha256}.mp3`)).body), file.sha256);
  });

  test('a second uploader of the same file waits, then finds it present and sends 0 bytes', async () => {
    const file = await localFile(t.scratch, 'twice.mp3', mp3Bytes(3.5 * MiB));
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const first = uploadFile(t.client(t.ownerKey, { onPart: (n) => n === 1 && gate }), file);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { body } = await batch(t, [file], t.authorKey);
    assert.equal(body.objects[0].status, 'uploading');
    assert.deepEqual(body.objects[0].progress, { received: 1, parts: 4 });
    const second = uploadFile(t.client(t.authorKey, { pollMs: 100 }), file);
    release();
    assert.deepEqual(await first, { status: 'present', sent: file.bytes });
    assert.deepEqual(await second, { status: 'present', sent: 0 });
    assert.equal(store.keys().filter((key) => key.startsWith('media/')).length, 1);
  });

  test('a session idle for ten minutes is taken over; its own parts then fail', async () => {
    const file = await localFile(t.scratch, 'idle.mp3', mp3Bytes(2.5 * MiB));
    await assert.rejects(uploadFile(killedAfter(t, 1), file), Killed);
    const before = await batch(t, [file], t.authorKey);
    assert.equal(before.body.objects[0].status, 'uploading');
    const stale = (await batch(t, [file])).body.objects[0].upload.href; // the owner's own session
    clock += 11 * 60 * 1000;
    const taken = await uploadFile(t.client(t.authorKey), file);
    assert.deepEqual(taken, { status: 'present', sent: file.bytes });
    const old = await request(t, `${stale}/complete`, { method: 'POST' });
    assert.equal(old.status, 410);
    assert.equal((await old.json()).error.code, 'UPLOAD_TAKEN_OVER');
    assert.equal(store.openUploads(), 0);
  });

  test('two sessions of one file that both complete leave one object; the second answers present', async () => {
    const bytes = mp3Bytes(2.5 * MiB);
    const file = await localFile(t.scratch, 'race.mp3', bytes);
    const declared = declare(SETTINGS, file).file;
    const context = (principal) => ({
      purpose: 'sources',
      site: { id: 'acme', store, settings: SETTINGS, scratchDir: t.scratch },
      settings: { partBytes: MiB, verifyExisting: false, now: () => clock },
      bodies: new BodyBudget(),
      principal,
    });
    const sessions = await Promise.all(
      ['account:a', 'account:b'].map(async (principal) => {
        const made = await createSession(store, {
          file: declared,
          mode: 'multipart',
          partBytes: MiB,
          principal,
          now: clock,
        });
        for (let n = 1; n <= 3; n++) {
          const piece = bytes.subarray((n - 1) * MiB, n * MiB);
          const part = { n, bytes: piece.length, sha256: sha256Of(piece) };
          await receivePart(context(principal), made.value.id, part, Readable.from([piece]));
        }
        return { id: made.value.id, principal };
      }),
    );
    const outcomes = await Promise.all(sessions.map(({ id, principal }) => completeUpload(context(principal), id)));
    assert.deepEqual(outcomes.map((each) => each.created).sort(), [false, true]);
    assert.equal(store.keys().filter((key) => key.startsWith('media/')).length, 1);
    assert.equal(store.openUploads(), 0);
  });

  test('spool path (a store without multipart): resumes on the same server, starts over on another', async () => {
    const plain = withoutMultipart(store);
    t.use(plain);
    const file = await localFile(t.scratch, 'spooled.mp3', mp3Bytes(4.5 * MiB));
    await assert.rejects(uploadFile(killedAfter(t, 2), file), Killed);
    t.use(plain, SETTINGS, await mkdtemp(path.join(os.tmpdir(), 'foliwake-other-scratch-')));
    await assert.rejects(uploadFile(killedAfter(t, 1), file), Killed); // the other server held nothing: part 1 again
    t.use(plain);
    const resumed = await uploadFile(t.client(), file);
    // The session now records part 1 (sent to the other server); this server holds it from the first run.
    assert.equal(resumed.sent, file.bytes - MiB);
    assert.equal(store.keys().filter((key) => key.startsWith('media/')).length, 1);
  });

  for (const travel of ['multipart', 'spool']) {
    test(`a client killed after the last part, before completing, completes on the next run (${travel})`, async () => {
      if (travel === 'spool') t.use(withoutMultipart(store));
      const file = await localFile(t.scratch, `last-${travel}.mp3`, mp3Bytes(3.5 * MiB));
      await assert.rejects(uploadFile(killedAfter(t, 4), file), Killed);
      assert.deepEqual(await uploadFile(t.client(), file), { status: 'present', sent: 0 });
      assert.equal((await store.head(`media/${file.sha256}.mp3`)).status, 'ok');
    });
  }

  test('parts a server spooled for a session that completed elsewhere are swept from it', async () => {
    const plain = withoutMultipart(store);
    const other = await mkdtemp(path.join(os.tmpdir(), 'foliwake-sweep-scratch-'));
    t.use(plain);
    const file = await localFile(t.scratch, 'swept.mp3', mp3Bytes(3.5 * MiB));
    await assert.rejects(uploadFile(killedAfter(t, 2), file), Killed);
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    const id = href.split('/').pop();
    t.use(plain, SETTINGS, other);
    assert.equal((await uploadFile(t.client(), file)).status, 'present'); // the other server takes it all
    assert.ok((await readdir(t.scratch)).includes(id), 'this server still holds parts of it');
    clock += 2 * 60 * 60 * 1000; // its folder rested for two hours
    t.use(plain);
    await batch(t, [file]);
    assert.ok(!(await readdir(t.scratch)).includes(id), 'the sweep removed them');
  });

  test('an expired session takes no more parts', async () => {
    const file = await localFile(t.scratch, 'expired.mp3', mp3Bytes(2.5 * MiB));
    await assert.rejects(uploadFile(killedAfter(t, 1), file), Killed);
    const { href } = (await batch(t, [file])).body.objects[0].upload;
    clock += 8 * 24 * 60 * 60 * 1000;
    const late = await request(t, href);
    assert.equal(late.status, 410);
    assert.equal((await late.json()).error.code, 'UPLOAD_EXPIRED');
    assert.equal(store.openUploads(), 0);
  });
});
