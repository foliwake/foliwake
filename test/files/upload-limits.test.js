// What large uploads need of a server (docs/contracts/files-api.md): time for a part on a slow line, disk that two
// uploads cannot both count on, a storage that asks for fewer requests, and an end for uploads that nobody finishes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { StoreError, createMemoryStore } from '@foliwake/versioned-repository/store';

import { uploadFile } from '../../dist/files/upload/client.js';
import { DEFAULT_PART_BYTES } from '../../dist/files/upload/context.js';
import { OPEN_UPLOADS_KEY } from '../../dist/files/upload/open-uploads.js';
import { KEPT_FREE_BYTES } from '../../dist/files/upload/scratch-space.js';
import { CLAIM_IDLE_MS, SESSION_LIFETIME_MS } from '../../dist/files/upload/sessions.js';
import { withMethod } from './large-helpers.js';
import { MiB, batch, localFile, mp3Bytes, request, sha256Of, startUploadApi } from './upload-helpers.js';

const TEN_MINUTES = 10 * 60 * 1000;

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
    });
  });
});
