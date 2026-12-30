// What an upload step holds while it waits for the store (src/files/upload/step-time.ts, store-json.ts): the memory for
// a picture, the turn of a session's completions and of its folder, pinned parts, room on the disk. A store that never
// settles one request, whichever it is, takes none of it away for good.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { checkPool } from '../../dist/files/check-pool/pool.js';
import { answerBatch } from '../../dist/files/upload/batch.js';
import { BodyBudget, holdingBody } from '../../dist/files/upload/body-budget.js';
import { claimUpload } from '../../dist/files/upload/claims.js';
import { completeUpload } from '../../dist/files/upload/complete.js';
import { declareForCatalog } from '../../dist/files/upload/catalog-files.js';
import { fitsNow } from '../../dist/files/upload/disk-reservations.js';
import { receivePart } from '../../dist/files/upload/parts.js';
import { hasReceipt } from '../../dist/files/upload/receipts.js';
import { sessionKey } from '../../dist/files/upload/sessions.js';
import { storeSingle } from '../../dist/files/upload/single.js';
import * as ledger from '../../dist/files/upload/spool-ledger.js';
import { pruneSpool, removeSpool } from '../../dist/files/upload/spool.js';
import { RECORD_ANSWERS_MS } from '../../dist/files/upload/store-json.js';
import { noisy } from './originals-helpers.js';
import { sha256Of } from './upload-helpers.js';

const PART = 64 * 1024;
const never = () => new Promise(() => {});

/** The requests a step makes of the store, by what it wants of them. */
const REQUESTS = {
  'the write of the file': (op, key) => op.startsWith('put') && key.startsWith('private/'),
  'the read of its receipt': (op, key) => op === 'get' && key.startsWith('file-facts/'),
  'the write of its receipt': (op, key) => op === 'putCreateOnly' && key.startsWith('file-facts/'),
};

/** `store`, which never settles the requests that `isStuck` names, for as long as `stuck.on`. */
function sticking(store, isStuck, stuck) {
  const wrapped = { ...store };
  for (const op of ['get', 'head', 'getStream', 'putCreateOnly', 'putStreamCreateOnly', 'putIfMatch']) {
    wrapped[op] = (key, ...rest) => {
      if (!stuck.on || !isStuck(op, key)) return store[op](key, ...rest);
      stuck.times += 1;
      return never();
    };
  }
  return wrapped;
}

describe('what an upload holds', { timeout: 60_000 }, () => {
  let scratch;
  let bytes;
  let other;
  let store;
  let bodies;
  before(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'foliwake-held-'));
    bytes = await noisy(200, 200).png().toBuffer();
    other = await noisy(200, 201).png().toBuffer();
    assert.ok(bytes.length > PART);
  });
  after(() => rm(scratch, { recursive: true, force: true }));
  beforeEach(() => {
    // As a local folder is: every part is spooled, and the file is stored on the same disk.
    const { createMultipart, putPart, completeMultipartCreateOnly, abortMultipart, multipartCreateOnly, ...folder } =
      createMemoryStore();
    store = folder;
    bodies = new BodyBudget(1);
  });

  const contextOf = (over, run = {}) => ({
    site: { id: 'acme', store: over, storage: 'a', settings: null, scratchDir: scratch, freeBytes: async () => 1e12 },
    settings: { partBytes: PART, verifyExisting: false, now: Date.now },
    ...{ principal: 'account:a', purpose: 'catalog', bodies, run },
    largeChecks: { start: () => 'busy', known: () => null },
  });
  const fileOf = (of) =>
    declareForCatalog({ settings: null }, { sha256: sha256Of(of), bytes: of.length, ext: 'png' }).file;
  const send = (context, of) => holdingBody(bodies, of.length, () => storeSingle(context, fileOf(of), of));

  /** A session with every part of the picture; its id. */
  async function sessionOf(of) {
    const context = contextOf(store);
    const { use } = await claimUpload(context, fileOf(of));
    for (let n = 1; (n - 1) * PART < of.length; n += 1) {
      const piece = of.subarray((n - 1) * PART, n * PART);
      await receivePart(context, use.id, { n, bytes: piece.length, sha256: sha256Of(piece) }, Readable.from([piece]));
    }
    return use.id;
  }

  for (const [name, isStuck] of Object.entries(REQUESTS)) {
    test(`a picture in one request, ${name} never settles: its memory is free again`, async () => {
      const stuck = { on: true, times: 0 };
      const context = contextOf(sticking(store, isStuck, stuck), { deadlineMs: 300 });
      const sent = send(context, bytes);
      await assert.rejects(send(contextOf(store), other), { code: 'FILE_UPLOADS_BUSY' });
      await assert.rejects(sent, { code: 'FILE_CHECK_TIMEOUT' });
      assert.equal(stuck.times, 1);
      assert.equal(bodies.heldBytes, 0);
      assert.equal((await send(contextOf(store), other)).status, 'present');
      assert.equal((await send(contextOf(store), bytes)).status, 'present', 'the same request again is safe');
    });
  }

  const COMPLETION = {
    ...REQUESTS,
    'the last write of its session': (op, key) => op === 'putIfMatch' && key.startsWith('uploads/up_'),
  };
  for (const [name, isStuck] of Object.entries(COMPLETION)) {
    test(`a picture in parts, ${name} never settles: all that its completion held is free again`, async () => {
      const id = await sessionOf(bytes);
      const stuck = { on: true, times: 0 };
      const context = contextOf(sticking(store, isStuck, stuck), { deadlineMs: 400 });
      const first = assert.rejects(completeUpload(context, id), { code: 'FILE_CHECK_TIMEOUT' });
      while (stuck.times === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      const second = completeUpload(contextOf(store), id); // it waits for the turn of the first
      await first;
      assert.equal((await second).status, 'present');
      assert.equal(bodies.heldBytes, 0);
      const dir = path.join(scratch, id);
      assert.equal(ledger.pinnedIn(dir).size, 0);
      await ledger.folderTurns.following(dir, async () => {}); // after the removal of its parts, queued by then
      assert.equal(ledger.chargedIn(dir), 0, 'its parts are gone');
      assert.equal(await hasReceipt(store, fileOf(bytes)), true);
      assert.equal((await send(contextOf(store), other)).status, 'present');
    });
  }

  /** The pool of the process, and the bytes in the budget at each check that begins. */
  function watchedPool() {
    const held = [];
    const check = (job) => {
      held.push(bodies.heldBytes);
      return checkPool().check(job);
    };
    return { held, check };
  }

  test('a picture that came in parts is in the budget while it is decoded, and refused without room', async () => {
    bodies = new BodyBudget(bytes.length + 10);
    const id = await sessionOf(bytes);
    const release = bodies.reserve(11);
    await assert.rejects(completeUpload(contextOf(store), id), { code: 'FILE_UPLOADS_BUSY' });
    release();
    const pool = watchedPool();
    assert.equal((await completeUpload(contextOf(store, { pool }), id)).status, 'present');
    assert.deepEqual(pool.held, [bytes.length]);
    assert.equal(bodies.heldBytes, 0);
  });

  test('stored pictures without receipts are checked as the budget has room, all of one batch', async () => {
    const pictures = [bytes, other, await noisy(200, 202).png().toBuffer()];
    for (const each of pictures) await store.putCreateOnly(fileOf(each).key, each);
    const largest = Math.max(...pictures.map((each) => each.length));
    bodies = new BodyBudget(largest);
    const pool = watchedPool();
    const objects = pictures.map((each) => ({ sha256: sha256Of(each), bytes: each.length, ext: 'png' }));
    const answer = await answerBatch(contextOf(store, { pool }), {}, objects, 'check');
    assert.deepEqual(
      answer.objects.map(({ status }) => status),
      ['present', 'present', 'present'],
    );
    const sizes = pictures.map((each) => each.length);
    assert.deepEqual([...pool.held].sort(), sizes.sort(), 'one at a time');
    assert.equal(bodies.heldBytes, 0);
  });

  /** The store as one that holds an object whole while it sends any part of it; `held`: the budget at each read. */
  function holdingWhole(over) {
    const held = [];
    const heldByStream = async (key) => {
      const found = await over.head(key);
      return found.status === 'ok' ? found.size : 0;
    };
    const getStream = (key, options) => {
      if (key.startsWith('media/') || key.startsWith('private/')) held.push(bodies.heldBytes);
      return over.getStream(key, options);
    };
    return { held, store: { ...over, heldByStream, getStream } };
  }

  test('what the store holds whole for a read is in the budget, also when the check needs none of it', async () => {
    const file = declareForCatalog(
      { settings: null },
      { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'fwdl' },
    ).file;
    await store.putCreateOnly(file.key, bytes);
    const whole = holdingWhole(store);
    bodies = new BodyBudget(bytes.length + 10);
    const objects = [{ sha256: file.sha256, bytes: file.bytes, ext: 'fwdl' }];
    const release = bodies.reserve(11);
    const asking = answerBatch(contextOf(whole.store), {}, objects, 'check');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(whole.held, [], 'it waits for room');
    release();
    assert.equal((await asking).objects[0].status, 'present');
    assert.ok(whole.held.length > 0 && whole.held.every((held) => held === bytes.length));
    assert.equal(bodies.heldBytes, 0);
  });

  test('a whole file sent again counts beside the one that is stored, and is refused without room for both', async () => {
    const whole = holdingWhole(store);
    bodies = new BodyBudget(2 * bytes.length);
    assert.equal((await send(contextOf(whole.store), bytes)).created, true);
    assert.deepEqual(await send(contextOf(whole.store), bytes), { status: 'present', created: false });
    assert.deepEqual([...new Set(whole.held)], [2 * bytes.length]);
    const release = bodies.reserve(1);
    await assert.rejects(send(contextOf(whole.store), bytes), { code: 'FILE_UPLOADS_BUSY' });
    release();
    assert.equal(bodies.heldBytes, 0);
  });

  test('a wait that is given up in the moment there is room holds nothing', async () => {
    await store.putCreateOnly(fileOf(bytes).key, bytes);
    const objects = [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'png' }];
    for (let turns = 0; turns < 30; turns += 1) {
      const release = bodies.reserve(1);
      const gone = new AbortController();
      const asking = answerBatch(contextOf(store, { signal: gone.signal }), {}, objects, 'check').catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 2));
      release();
      for (let turn = 0; turn < turns; turn += 1) await null;
      gone.abort(new Error('left'));
      await asking;
      await new Promise((resolve) => setTimeout(resolve, 2));
      assert.equal(bodies.heldBytes, 0, `aborted after ${turns} turns`);
    }
  });

  test('a store that never says which object it has ends the question about a refused one in its time', async () => {
    const file = { sha256: sha256Of(bytes), bytes: bytes.length, ext: 'fwdl' };
    const { key } = declareForCatalog({ settings: null }, file).file;
    await store.putCreateOnly(key, bytes);
    const silent = { ...store, getStream: never };
    const refusal = { code: 'FILE_STORED_DIFFERENT', message: 'other bytes' };
    const largeChecks = { start: () => 'busy', known: () => ({ status: 'refused', refusal, revision: 'before' }) };
    const gone = new AbortController();
    const asked = (run) => {
      const context = { ...contextOf(silent, { largeOver: 1, ...run }), largeChecks };
      return answerBatch(context, {}, [file], 'check');
    };
    await assert.rejects(asked({ deadlineMs: 100 }), { code: 'FILE_CHECK_TIMEOUT' });
    const left = asked({ signal: gone.signal });
    setTimeout(() => gone.abort(new Error('left')), 20);
    await assert.rejects(left, /left/);
    assert.equal(bodies.heldBytes, 0);
  });

  test('a check that finds no room in its time ends without a verdict, and holds nothing', async () => {
    await store.putCreateOnly(fileOf(bytes).key, bytes);
    const release = bodies.reserve(1);
    const objects = [{ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'png' }];
    const asking = answerBatch(contextOf(store, { deadlineMs: 200 }), {}, objects, 'check');
    await assert.rejects(asking, { code: 'FILE_CHECK_TIMEOUT' });
    release();
    assert.equal(bodies.heldBytes, 0);
  });

  test('requests that wait for the folder of a session are bounded, and one that leaves holds nothing', async () => {
    const { use } = await claimUpload(contextOf(store), fileOf(bytes));
    const piece = bytes.subarray(0, PART);
    const part = { n: 1, bytes: PART, sha256: sha256Of(piece) };
    let open;
    const opened = new Promise((resolve) => (open = resolve));
    const reads = { count: 0 };
    // The first look at the session is that of the request; the second is made in the turn of the folder.
    const holding = () => {
      let looks = 0;
      const get = async (key) => {
        if (key === sessionKey(use.id) && (looks += 1) > 1) {
          reads.count += 1;
          await opened;
        }
        return store.get(key);
      };
      return { ...store, get };
    };
    const gone = new AbortController();
    const sendPart = (signal) => receivePart(contextOf(holding(), { signal }), use.id, part, Readable.from([piece]));
    const first = sendPart().catch((error) => error);
    while (reads.count === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const waiting = Array.from({ length: ledger.FOLDER_REQUESTS_AT_ONCE - 1 }, () => sendPart(gone.signal));
    const left = Promise.allSettled(waiting);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assert.rejects(sendPart(), (error) => {
      assert.deepEqual([error.status, error.code], [503, 'FILE_UPLOADS_BUSY']);
      return error.detail.retryAfter > 0;
    });
    gone.abort(new Error('left'));
    const reasons = (await left).map(({ reason }) => reason?.message);
    assert.deepEqual(new Set(reasons), new Set(['left']), 'at once, while the first still has its turn');
    assert.equal(reads.count, 1, 'none of them had its turn');
    open();
    assert.deepEqual(await first, { nextPart: 2 });
    const request = { dir: null, need: { spool: 100, copy: 0 }, since: Infinity, keptFree: 0, disk: 'any' };
    const isFree = await fitsNow({ ...request, freeBytes: async () => 100, signal: undefined });
    assert.equal(isFree, true, 'nobody holds the reservation of the session');
    await removeSpool({ scratchDir: scratch }, use.id);
  });

  test('a client that leaves with its part written does not wait for the turn of a stuck folder', async () => {
    const { use } = await claimUpload(contextOf(store), fileOf(bytes));
    const dir = path.join(scratch, use.id);
    const piece = bytes.subarray(0, PART);
    const part = { n: 1, bytes: PART, sha256: sha256Of(piece) };
    let endBody;
    const bodyMayEnd = new Promise((resolve) => (endBody = resolve));
    const body = Readable.from(
      (async function* () {
        yield piece;
        await bodyMayEnd;
      })(),
    );
    const gone = new AbortController();
    const sent = receivePart(contextOf(store, { signal: gone.signal }), use.id, part, body).catch((error) => error);
    while (ledger.onDiskIn(dir) < PART) await new Promise((resolve) => setTimeout(resolve, 5));
    let open;
    const stuck = ledger.folderTurns.following(dir, () => new Promise((resolve) => (open = resolve)));
    endBody();
    await new Promise((resolve) => setTimeout(resolve, 50)); // the part waits for its turn to be put in place
    gone.abort(new Error('left'));
    const waited = new Promise((resolve) => setTimeout(resolve, 2_000, 'still waiting'));
    const ended = await Promise.race([sent, waited]);
    open();
    await stuck;
    assert.equal(ended.message, 'left');
    assert.equal(ledger.chargedIn(dir), 0, 'its copy is gone');
    await removeSpool({ scratchDir: scratch }, use.id);
  });

  test('a client that leaves while the file is written does not stop it: the next request finds it', async () => {
    const id = await sessionOf(bytes);
    const gone = new AbortController();
    const { putStreamCreateOnly } = store;
    store.putStreamCreateOnly = async (...args) => {
      gone.abort(new Error('the client left'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      return putStreamCreateOnly(...args);
    };
    assert.deepEqual(await completeUpload(contextOf(store, { signal: gone.signal }), id), {
      status: 'present',
      created: true,
    });
  });
});

describe('the small records', () => {
  afterEach(() => mock.timers.reset());

  test('one that is never answered ends the step of the folder, and the next step has its turn', async () => {
    const store = createMemoryStore();
    const id = `up_${'1'.repeat(32)}`;
    const stuck = { on: true, times: 0 };
    const over = sticking(store, (op, key) => op === 'get' && key === sessionKey(id), stuck);
    const site = { id: 'acme', store: over, scratchDir: '/nowhere' };
    mock.timers.enable({ apis: ['setTimeout'] });
    const first = assert.rejects(pruneSpool(site, id), { kind: 'unavailable' });
    const second = pruneSpool({ ...site, store }, id);
    while (stuck.times === 0) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(RECORD_ANSWERS_MS);
    await first;
    assert.equal(await second, 0);
  });
});
