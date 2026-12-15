// The clients of a large indexed file (src/files/upload/client.ts, client-check.ts; `asset add`, a folder push): the
// parts are sent once, also over a lost answer or a server that died; the client then waits for the server's check on
// a clock of its own and calls the file stored only when the server accepted it. Only then a pointer is written.
// Server processes of their own over SeaweedFS are in large-processes.test.js.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { CheckPool } from '../../dist/files/check-pool/pool.js';
import { addAsset, assetStatus } from '../../dist/files/local/assets.js';
import { ensureBlobs } from '../../dist/files/local/folder-assets.js';
import { uploadFile } from '../../dist/files/upload/client.js';
import { LargeChecks } from '../../dist/files/upload/large-checks.js';
import { FWIX_TYPE, INDEXED_DATA, withBrokenTail } from './indexed-helpers.js';
import * as large from './large-helpers.js';
import { localFile, sha256Of, startUploadApi } from './upload-helpers.js';

const { LARGE_OVER, asked, keyOf, receiptOf } = large;
const PART = 256 * large.KiB;

describe('the clients of a large file', { timeout: 180_000 }, () => {
  let store;
  let good;
  const open = [];
  async function server(options = {}) {
    const largeChecks = options.largeChecks ?? new LargeChecks(options);
    const t = await startUploadApi({ partBytes: PART, largeOver: LARGE_OVER, largeChecks });
    t.use(store, INDEXED_DATA);
    open.push(async () => {
      await largeChecks.close?.();
      await t.close();
    });
    return t;
  }
  const closeAll = async () => {
    for (const close of open.splice(0)) await close();
  };
  beforeEach(async () => {
    await closeAll();
    store = createMemoryStore();
    good ??= await large.largeFile();
  });
  after(closeAll);

  const clientOf = (t, extra = {}) => t.client(t.ownerKey, { pollMs: 20, ...extra });
  const fileOf = (t, bytes) => localFile(t.scratch, `${sha256Of(bytes).slice(0, 8)}.fwix`, bytes);
  const stored = (bytes) => store.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
  const receipt = async (bytes) => (await store.head(receiptOf(bytes))).status;
  /** A fetch that passes every request through `change(url, send)`. */
  const through = (change) => (url, init) => change(String(url), () => fetch(url, init));

  test('a good file: sent once, waited for, and present by its receipt; a second run sends nothing', async () => {
    const t = await server();
    const file = await fileOf(t, good);
    let checks = 0;
    const onCheck = () => {
      checks += 1;
    };
    assert.deepEqual(await uploadFile(clientOf(t, { onCheck }), file), { status: 'present', sent: good.length });
    assert.equal(await receipt(good), 'ok');
    assert.equal(checks, 1);
    assert.deepEqual(await uploadFile(clientOf(t, { onCheck }), file), { status: 'present', sent: 0 });
    assert.equal(checks, 1, 'an accepted file is not waited for');
  });

  test('a broken tail: the client gets the refusal, also from a second run that sends nothing', async () => {
    const t = await server();
    const broken = withBrokenTail(good);
    const file = await fileOf(t, broken);
    for (let round = 0; round < 2; round += 1) {
      await assert.rejects(uploadFile(clientOf(t), file), { status: 422, code: 'CONTENT_DATA_INVALID' });
    }
    assert.equal(store.log.filter(([op]) => op === 'createMultipart').length, 1, 'one upload');
    assert.equal(await receipt(broken), 'missing');
  });

  test('a check without a verdict ends the wait with its reason; a rerun passes and sends nothing', async () => {
    let fails = true;
    const inner = new CheckPool({ threads: 1 });
    const pool = {
      check: (each) => (fails ? Promise.reject(new Error('thread lost')) : inner.check(each)),
      close: () => inner.close(),
    };
    const t = await server({ pool });
    const file = await fileOf(t, good);
    await assert.rejects(uploadFile(clientOf(t), file), { status: 503, code: 'CHECK_UNFINISHED' });
    fails = false;
    assert.deepEqual(await uploadFile(clientOf(t), file), { status: 'present', sent: 0 });
  });

  test('questions that reach only another process: the wait ends by its own clock and says to run it again', async () => {
    const other = await server();
    const never = { check: () => new Promise(() => {}), close: async () => {} };
    const slow = await server({ pool: never });
    const file = await fileOf(slow, good);
    const viaOther = (url, init) => {
      if (!String(init.body).includes('"operation":"check"')) return fetch(url, init);
      const headers = { ...init.headers, authorization: `Bearer ${other.ownerKey}` };
      return fetch(String(url).replace(slow.api.base, other.api.base), { ...init, headers });
    };
    const impatient = clientOf(slow, { fetch: viaOther, maxCheckMs: 300 });
    const over = { code: 'FILE_CHECK_WAIT_TIMEOUT', message: /Run the same command again/ };
    await assert.rejects(uploadFile(impatient, file), over);
    assert.equal(await receipt(good), 'missing');
  });

  test('the answer of the completion is lost: the client asks again and sends no part twice', async () => {
    const t = await server();
    const file = await fileOf(t, good);
    let lost = 0;
    const fetchLosing = through(async (url, send) => {
      const answer = await send();
      if (!url.endsWith('/complete') || lost > 0) return answer;
      lost += 1;
      throw new TypeError('fetch failed');
    });
    const sent = await uploadFile(clientOf(t, { fetch: fetchLosing }), file);
    assert.deepEqual([sent, lost], [{ status: 'present', sent: good.length }, 1]);
  });

  test('a gateway error for a completion the server never got: asked again, completed, accepted', async () => {
    const t = await server();
    let refused = 0;
    const gateway = through((url, send) => {
      if (!url.endsWith('/complete') || refused > 0) return send();
      refused += 1;
      return Promise.resolve(new Response('<html>bad gateway</html>', { status: 502 }));
    });
    const sent = await uploadFile(clientOf(t, { fetch: gateway }), await fileOf(t, good));
    assert.deepEqual([sent, refused], [{ status: 'present', sent: good.length }, 1]);
  });

  test('a server that fails every time is told after a few tries', async () => {
    const t = await server();
    let tries = 0;
    const down = through((url, send) => {
      if (!url.endsWith('/complete')) return send();
      tries += 1;
      return Promise.resolve(new Response('', { status: 503 }));
    });
    await assert.rejects(uploadFile(clientOf(t, { fetch: down }), await fileOf(t, good)), { status: 503 });
    assert.equal(tries, 3);
  });

  test('questions that fail on their way do not end the wait', async () => {
    const t = await server();
    let failed = 0;
    const flaky = (url, init) => {
      if (!String(init.body).includes('"operation":"check"') || failed >= 3) return fetch(url, init);
      failed += 1;
      if (failed === 1) return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve(new Response('', { status: failed === 2 ? 504 : 429 }));
    };
    assert.equal((await uploadFile(clientOf(t, { fetch: flaky }), await fileOf(t, good))).status, 'present');
    assert.equal(failed, 3);
  });

  test('two large files at once: the second client comes back until its file is checked', async () => {
    const t = await server();
    const files = [good, await large.largeFile(), await large.largeFile()];
    const locals = await Promise.all(files.map((bytes) => fileOf(t, bytes)));
    const uploads = await Promise.all(locals.map((file) => uploadFile(clientOf(t), file)));
    assert.deepEqual(
      uploads,
      files.map((bytes) => ({ status: 'present', sent: bytes.length })),
    );
  });

  test('the client dies after the completion: the check still ends, and the next run only finds it', async () => {
    const t = await server();
    const file = await fileOf(t, good);
    const dies = through(async (url, send) => {
      const answer = await send();
      if (url.endsWith('/complete')) throw new Error('killed');
      return answer;
    });
    await assert.rejects(uploadFile(clientOf(t, { fetch: dies }), file), /killed/);
    while ((await asked(t, good)).status === 'verifying') await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await receipt(good), 'ok', 'nobody asked for it');
    assert.deepEqual(await uploadFile(clientOf(t), file), { status: 'present', sent: 0 });
  });

  test('asset add writes the pointer only when the server accepted the file', async () => {
    const t = await server();
    const refusing = await server({
      pool: {
        check: async () => ({ ok: false, code: 'CONTENT_DATA_INVALID', message: 'refused here', fix: '' }),
        close: async () => {},
      },
    });
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-large-add-'));
    try {
      await mkdir(path.join(root, '.git'));
      const file = path.join(root, 'games.fwix');
      await writeFile(file, good);
      await assert.rejects(addAsset(clientOf(refusing), file), { code: 'CONTENT_DATA_INVALID' });
      await assert.rejects(stat(`${file}.ptr`), { code: 'ENOENT' });
      const added = await addAsset(clientOf(t), file);
      assert.deepEqual([added.sha256, added.sent], [sha256Of(good), 0]);
      assert.equal(JSON.parse(await readFile(`${file}.ptr`, 'utf8')).sha256, sha256Of(good));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('asset status tells a stored file that is not accepted; a push with its pointer alone has it checked', async () => {
    const t = await server();
    await stored(good);
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-large-status-'));
    try {
      const pointer = large.pointerOf(good);
      const { pointerBytes } = await import('../../dist/files/pointer.js');
      await writeFile(path.join(root, 'games.fwix.ptr'), pointerBytes(pointer));
      const { states } = await assetStatus(clientOf(t), root);
      assert.deepEqual([states[0].store, states[0].code], ['unverified', undefined]);
      const blob = { ...pointer, path: 'games.fwix', ext: 'fwix', local: null, pointed: true };
      const { outcomes, sent } = await ensureBlobs(clientOf(t), [blob]);
      assert.deepEqual([outcomes[0].state, sent], ['uploaded', 0]);
      assert.equal(await receipt(good), 'ok');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a push whose pointer names a file the store does not hold is told so', async () => {
    const t = await server();
    const blob = { ...large.pointerOf(good), path: 'games.fwix', ext: 'fwix', local: null, pointed: true };
    const { outcomes } = await ensureBlobs(clientOf(t), [blob]);
    assert.equal(outcomes[0].state, 'missing');
  });
});
