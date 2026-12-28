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

import { BodyBudget, holdingBody } from '../../dist/files/upload/body-budget.js';
import { claimUpload } from '../../dist/files/upload/claims.js';
import { completeUpload } from '../../dist/files/upload/complete.js';
import { declareForCatalog } from '../../dist/files/upload/catalog-files.js';
import { receivePart } from '../../dist/files/upload/parts.js';
import { hasReceipt } from '../../dist/files/upload/receipts.js';
import { sessionKey } from '../../dist/files/upload/sessions.js';
import { storeSingle } from '../../dist/files/upload/single.js';
import * as ledger from '../../dist/files/upload/spool-ledger.js';
import { pruneSpool } from '../../dist/files/upload/spool.js';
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
  const send = (context, of) => holdingBody(bodies, fileOf(of), () => storeSingle(context, fileOf(of), of));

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
      await ledger.inTurn(dir, async () => {}); // the last one to let go of a part has queued its removal
      assert.equal(ledger.chargedIn(dir), 0, 'its parts are gone');
      assert.equal(await hasReceipt(store, fileOf(bytes)), true);
      assert.equal((await send(contextOf(store), other)).status, 'present');
    });
  }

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
