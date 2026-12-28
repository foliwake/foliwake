// What large uploads need of a server (docs/contracts/files-api.md): time for a part on a slow line, disk that two
// uploads cannot both count on, a storage that asks for fewer requests, and an end for uploads that nobody finishes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { MultipartUploadGone, StoreError, createMemoryStore } from '@foliwake/versioned-repository/store';

import { uploadFile } from '../../dist/files/upload/client.js';
import { DEFAULT_PART_BYTES } from '../../dist/files/upload/context.js';
import { OPEN_UPLOADS_KEY } from '../../dist/files/upload/open-uploads.js';
import { KEPT_FREE_BYTES } from '../../dist/files/upload/scratch-space.js';
import { CLAIM_IDLE_MS, SESSION_LIFETIME_MS } from '../../dist/files/upload/sessions.js';
import { withMethod } from './large-helpers.js';
import { MiB, batch, localFile, mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

const TEN_MINUTES = 10 * 60 * 1000;

/** The bytes of every file below a folder. */
async function bytesBelow(folder) {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const sizes = entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      stat(path.join(entry.parentPath, entry.name)).then(
        ({ size }) => size,
        () => 0,
      ),
    );
  return (await Promise.all(sizes)).reduce((sum, size) => sum + size, 0);
}

describe('large uploads', { timeout: 120_000 }, () => {
  let t;
  let store;
  let clock;
  let storages = 0;
  before(async () => (t = await startUploadApi({ now: () => clock })));
  after(() => t?.close());
  beforeEach(() => {
    clock = Date.now();
    store = createMemoryStore();
    use(store);
  });

  /** Each test has a storage of its own, so that what one swept does not count for the next. */
  function use(next, more = {}) {
    t.use(next, undefined, t.scratch, { storage: `storage-${(storages += 1)}`, ...more });
  }

  const fileOf = (name, megabytes) => localFile(t.scratch, `${name}.mp3`, mp3Bytes(megabytes * MiB));
  const declared = ({ sha256, bytes, ext }) => ({ sha256, bytes, ext });
  const begin = async (file) => (await batch(t, [declared(file)])).body.objects[0];
  const openList = async () => {
    const found = await store.get(OPEN_UPLOADS_KEY);
    return found.status === 'ok' ? Object.keys(JSON.parse(found.body).sessions) : [];
  };

  function sendPart(href, bytes, n) {
    const body = bytes.subarray((n - 1) * MiB, n * MiB);
    const headers = { 'x-part-sha256': sha256Of(body) };
    return request(t, `${href}/parts/${n}`, { method: 'PUT', headers, body });
  }

  test('a listener gives a part of 16 MiB the time it needs at 1 Mbit/s', () => {
    const needed = (DEFAULT_PART_BYTES * 8) / 1_000_000;
    assert.ok(t.api.api.server.requestTimeout / 1000 > needed * 1.5, `${needed} s are needed`);
  });

  describe('a storage that answers 429', () => {
    const throttled = () => new StoreError('unavailable', 'putPart: HTTP 429', { status: 429 });

    /** Refuses the first `times` parts; `early`: before it reads a byte. */
    const throttling = (times, early) => {
      let left = times;
      return withMethod(store, 'putPart', async (putPart, args) => {
        if (left-- <= 0) return putPart(...args);
        const [, , , body] = args;
        if (early) await body.cancel();
        else for await (const _ of body);
        throw throttled();
      });
    };

    for (const early of [true, false]) {
      test(`${early ? 'before' : 'after'} the part was read: 503, and the same part is taken later`, async () => {
        use(throttling(1, early));
        const bytes = mp3Bytes(1.5 * MiB);
        const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
        const busy = await sendPart(upload.href, bytes, 1);
        const { error } = await busy.json();
        assert.deepEqual([busy.status, error.code, error.retryAfter], [503, 'STORE_BUSY', 5]);
        assert.equal(busy.headers.get('retry-after'), '5');
        assert.deepEqual(await (await sendPart(upload.href, bytes, 1)).json(), { nextPart: 2 });
        // The body of the refused part was read to its end, so its connection serves the next request.
        const states = await Promise.all(Array.from({ length: 4 }, () => request(t, upload.href)));
        assert.deepEqual(new Set(states.map(({ status }) => status)), new Set([200]));
      });
    }

    test('the client sends each part again until the storage takes it', async () => {
      use(throttling(3, false));
      const file = await fileOf('throttled', 2.5);
      assert.equal((await uploadFile(t.client(t.ownerKey, { pollMs: 5 }), file)).status, 'present');
    });
  });

  describe('uploads nobody finishes', () => {
    test('are ended at the store once their time is over, by the next upload', async () => {
      const bytes = mp3Bytes(2.5 * MiB);
      const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
      await sendPart(upload.href, bytes, 1);
      assert.deepEqual([store.openUploads(), await openList()], [1, [upload.href.split('/').at(-1)]]);
      clock += SESSION_LIFETIME_MS - TEN_MINUTES;
      await begin(await fileOf('other', 0.1));
      assert.equal(store.openUploads(), 1, 'not before');
      clock += TEN_MINUTES;
      await begin(await fileOf('other', 0.1));
      assert.deepEqual([store.openUploads(), await openList()], [0, []]);
      const ended = await sendPart(upload.href, bytes, 2);
      assert.deepEqual([ended.status, (await ended.json()).error.code], [410, 'UPLOAD_EXPIRED']);
    });

    test('one that the store could not drop is dropped by a later look', async () => {
      const bytes = mp3Bytes(2.5 * MiB);
      const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
      await sendPart(upload.href, bytes, 1);
      const abort = store.abortMultipart;
      store.abortMultipart = () => Promise.reject(new StoreError('unavailable', 'abortMultipart: no answer'));
      await request(t, upload.href, { method: 'DELETE' });
      assert.deepEqual([store.openUploads(), (await openList()).length], [1, 1], 'it stays written down');
      store.abortMultipart = abort;
      clock += SESSION_LIFETIME_MS + 1;
      await begin(await fileOf('other', 0.1));
      assert.deepEqual([store.openUploads(), await openList()], [0, []]);
    });

    /** A store that does not drop an upload until `mends` is called. */
    function stubborn() {
      const abort = store.abortMultipart;
      store.abortMultipart = () => Promise.reject(new StoreError('unavailable', 'abortMultipart: no answer'));
      return () => (store.abortMultipart = abort);
    }
    const nextSweep = async () => {
      clock += TEN_MINUTES;
      await begin(await fileOf('other', 0.1));
    };

    test('a finished one that lost to another upload is dropped by a later look, however often it fails', async () => {
      const bytes = mp3Bytes(2.5 * MiB);
      const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
      for (const n of [1, 2, 3]) await sendPart(upload.href, bytes, n);
      const mends = stubborn();
      await store.putCreateOnly(`media/${sha256Of(bytes)}.mp3`, bytes, 'audio/mpeg');
      const completed = await request(t, `${upload.href}/complete`, { method: 'POST' });
      assert.equal((await completed.json()).status, 'present');
      clock += SESSION_LIFETIME_MS;
      await nextSweep();
      assert.deepEqual([store.openUploads(), (await openList()).length], [1, 1], 'it stays written down');
      mends();
      await nextSweep();
      assert.deepEqual([store.openUploads(), await openList()], [0, []]);
    });

    test('one that lost to another first part of its session is dropped too', async () => {
      const bytes = mp3Bytes(2.5 * MiB);
      const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
      const mends = stubborn();
      const { createMultipart } = store;
      const begun = { count: 0 };
      const both = new Promise((resolve) => (begun.both = resolve));
      store.createMultipart = async (...args) => {
        if ((begun.count += 1) === 2) begun.both();
        await both;
        return createMultipart(...args);
      };
      const answers = await Promise.all([1, 2].map(() => sendPart(upload.href, bytes, 1)));
      assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
      assert.equal(store.openUploads(), 2);
      mends();
      await request(t, upload.href, { method: 'DELETE' });
      assert.equal(store.openUploads(), 1, 'no session names this one');
      clock += SESSION_LIFETIME_MS;
      await nextSweep();
      assert.equal(store.openUploads(), 0);
    });

    test('an upload the store does not know any more is struck out', async () => {
      const bytes = mp3Bytes(2.5 * MiB);
      const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
      await sendPart(upload.href, bytes, 1);
      const abort = store.abortMultipart;
      store.abortMultipart = async (...args) => {
        await abort(...args);
        throw new MultipartUploadGone('abortMultipart: no such upload');
      };
      await request(t, upload.href, { method: 'DELETE' });
      assert.deepEqual([store.openUploads(), await openList()], [0, []]);
    });

    test('a finished and an aborted upload leave nothing behind', async () => {
      await uploadFile(t.client(), await fileOf('finished', 2.5));
      const bytes = mp3Bytes(2.5 * MiB);
      const { upload } = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
      await sendPart(upload.href, bytes, 1);
      await request(t, upload.href, { method: 'DELETE' });
      assert.deepEqual([store.openUploads(), await openList()], [0, []]);
    });
  });

  describe('scratch disk', () => {
    /** A store as a local folder is: every part is spooled, and the file is stored on the same disk. */
    function onDisk(free) {
      const { createMultipart, putPart, completeMultipartCreateOnly, abortMultipart, ...folder } = store;
      use(folder, { freeBytes: async () => KEPT_FREE_BYTES + free });
    }
    /** What an upload of so many megabytes takes: its spool, two parts, and the stored file. */
    const needOf = (megabytes) => (2 * megabytes + 2) * MiB;
    /** Not enough for two of 3 MB, also when a part of the first is on the disk already. */
    const ROOM_FOR_ONE = 2 * needOf(3) - MiB - 1;
    /** Not enough for one of 3 MB beside another whose parts are all there and whose copy is still to be written. */
    const ROOM_BESIDE_COPY = needOf(3) + (needOf(3) - 3 * MiB) - 1;

    test('an upload that has no room is refused before a byte of it', async () => {
      const file = await fileOf('large', 3);
      onDisk(needOf(3) - 1);
      const refused = await begin(file);
      assert.deepEqual([refused.status, refused.code], ['refused', 'FILE_SCRATCH_FULL']);
      onDisk(needOf(3));
      assert.equal((await begin(file)).status, 'missing');
    });

    test('two uploads at once do not count on the same room', async () => {
      const [first, second] = [mp3Bytes(3 * MiB), mp3Bytes(3 * MiB)];
      onDisk(ROOM_FOR_ONE);
      const sessions = [];
      for (const bytes of [first, second]) {
        sessions.push((await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' })).upload.href);
      }
      const answers = await Promise.all([sendPart(sessions[0], first, 1), sendPart(sessions[1], second, 1)]);
      assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 507]);
      const taken = answers.findIndex(({ status }) => status === 200);
      const other = { href: sessions[1 - taken], bytes: [first, second][1 - taken] };
      assert.equal((await answers[1 - taken].json()).error.code, 'FILE_SCRATCH_FULL');
      assert.equal((await begin(await fileOf('third', 3))).code, 'FILE_SCRATCH_FULL', 'a third is not begun');
      const own = declared({ sha256: sha256Of([first, second][taken]), bytes: 3 * MiB, ext: 'mp3' });
      assert.equal((await batch(t, [own])).body.objects[0].status, 'missing', 'the one that has room goes on');
      await request(t, sessions[taken], { method: 'DELETE' });
      assert.equal((await sendPart(other.href, other.bytes, 1)).status, 200, 'the room is given back');
      await request(t, other.href, { method: 'DELETE' });
    });

    test('the promise of an idle upload lapses', async () => {
      const [first, second] = [mp3Bytes(3 * MiB), mp3Bytes(3 * MiB)];
      onDisk(ROOM_FOR_ONE);
      const hrefOf = async (bytes) =>
        (await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' })).upload.href;
      const [idle, active] = [await hrefOf(first), await hrefOf(second)];
      assert.equal((await sendPart(idle, first, 1)).status, 200);
      assert.equal((await sendPart(active, second, 1)).status, 507);
      clock += CLAIM_IDLE_MS;
      assert.equal((await sendPart(active, second, 1)).status, 200);
      await request(t, active, { method: 'DELETE' });
    });

    const hrefOf = async (bytes) =>
      (await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' })).upload.href;
    const complete = (href) => request(t, `${href}/complete`, { method: 'POST' });
    async function sendAll(href, bytes) {
      for (let n = 1; (n - 1) * MiB < bytes.length; n += 1) {
        const sent = await sendPart(href, bytes, n);
        assert.equal(sent.status, 200, await sent.text());
      }
    }
    /** The store's writes of whole files, each held up until `open()`; `begun` settles when the first one is there. */
    function heldWrites() {
      const held = { writes: 0 };
      const gate = new Promise((resolve) => (held.open = resolve));
      held.begun = new Promise((resolve) => (held.isThere = resolve));
      const { putStreamCreateOnly } = store;
      store.putStreamCreateOnly = async (...args) => {
        held.writes += 1;
        held.isThere();
        await gate;
        return putStreamCreateOnly(...args);
      };
      return held;
    }

    test('two completions of one upload write one copy, and both say that the file is stored', async () => {
      const held = heldWrites();
      onDisk(needOf(3));
      const bytes = mp3Bytes(3 * MiB);
      const href = await hrefOf(bytes);
      await sendAll(href, bytes);
      const both = [complete(href), complete(href)];
      await held.begun;
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(held.writes, 1);
      held.open();
      const answers = await Promise.all((await Promise.all(both)).map((answer) => answer.json()));
      assert.deepEqual(answers.map(({ status, created }) => [status, created]).sort(), [
        ['present', false],
        ['present', true],
      ]);
      assert.equal(held.writes, 1);
    });

    test('a completion that takes longer than an idle upload may keeps its room', async () => {
      const held = heldWrites();
      onDisk(ROOM_BESIDE_COPY);
      const [first, second] = [mp3Bytes(3 * MiB), mp3Bytes(3 * MiB)];
      const [slow, other] = [await hrefOf(first), await hrefOf(second)];
      await sendAll(slow, first);
      const completing = complete(slow);
      await held.begun;
      clock += 3 * CLAIM_IDLE_MS;
      assert.equal((await sendPart(other, second, 1)).status, 507);
      held.open();
      assert.equal((await (await completing).json()).status, 'present');
      assert.equal((await sendPart(other, second, 1)).status, 200, 'given back once it is stored');
      await request(t, other, { method: 'DELETE' });
    });

    test('a completion whose room lapsed asks for it again, and keeps its parts when it is not there', async () => {
      onDisk(ROOM_BESIDE_COPY - MiB); // a part of the other one is written
      const [first, second] = [mp3Bytes(3 * MiB), mp3Bytes(3 * MiB)];
      const [idle, active] = [await hrefOf(first), await hrefOf(second)];
      await sendAll(idle, first);
      clock += CLAIM_IDLE_MS;
      assert.equal((await sendPart(active, second, 1)).status, 200);
      const refused = await complete(idle);
      assert.deepEqual([refused.status, (await refused.json()).error.code], [507, 'FILE_SCRATCH_FULL']);
      await request(t, active, { method: 'DELETE' });
      assert.equal((await (await complete(idle)).json()).status, 'present', 'no part was sent again');
    });

    test('after a restart in the middle the room is asked for anew', async () => {
      onDisk(needOf(3));
      const bytes = mp3Bytes(3 * MiB);
      const href = await hrefOf(bytes);
      await sendPart(href, bytes, 1);
      const { site } = t.state;
      // What the process before left is on the disk, and nothing of it is reserved here.
      const other = { ...site, storage: 'after-restart', scratchDir: `${t.scratch}-restarted` };
      t.state.site = { ...other, freeBytes: async () => KEPT_FREE_BYTES + needOf(3) - MiB };
      clock += CLAIM_IDLE_MS;
      const full = await sendPart(href, bytes, 1);
      assert.equal(full.status, 507);
      t.state.site = other;
      await sendAll(href, bytes);
      assert.equal((await (await complete(href)).json()).status, 'present');
      await rm(other.scratchDir, { recursive: true, force: true });
    });

    test('many uploads at once never take more than there is, and all end', async () => {
      const room = 3 * 3 * MiB + needOf(3); // for the last of four beside the three that are stored
      const copied = { bytes: 0 };
      let most = 0;
      const used = async () => (await bytesBelow(t.scratch)) + copied.bytes;
      const { putStreamCreateOnly } = store;
      store.putStreamCreateOnly = (key, body, options) => {
        const count = new TransformStream({
          async transform(piece, controller) {
            copied.bytes += piece.byteLength;
            most = Math.max(most, (await used()) - before);
            controller.enqueue(piece);
          },
        });
        return putStreamCreateOnly(key, body.pipeThrough(count), options);
      };
      const before = await bytesBelow(t.scratch);
      onDisk(0);
      t.state.site.freeBytes = async () => {
        const taken = (await used()) - before;
        most = Math.max(most, taken);
        return KEPT_FREE_BYTES + room - taken;
      };
      const upload = async () => {
        const bytes = mp3Bytes(3 * MiB);
        for (;;) {
          const status = await uploadOnce(bytes);
          if (status === 'present') return status;
          await new Promise((resolve) => setTimeout(resolve, 500)); // the routes count the batches of a minute
        }
      };
      async function uploadOnce(bytes) {
        const answer = await begin({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' });
        if (answer.status !== 'missing') return answer.status;
        const { href, nextPart, parts } = answer.upload;
        for (let n = nextPart; n <= parts; n += 1) {
          if ((await sendPart(href, bytes, n)).status !== 200) return 'later';
        }
        return (await (await complete(href)).json()).status;
      }
      assert.deepEqual(await Promise.all([1, 2, 3, 4].map(upload)), Array(4).fill('present'));
      assert.equal(copied.bytes, 12 * MiB, 'one copy of each');
      assert.ok(most > needOf(3) && most <= room, `${most} bytes of ${room}`);
    });
  });
});
