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
import { FWIX_TYPE, INDEXED_DATA, indexedFileOfSize, withBrokenTail } from './indexed-helpers.js';
import * as large from './large-helpers.js';
import { MiB, localFile, sha256Of, startUploadApi } from './upload-helpers.js';

const { LARGE_OVER, asked, keyOf, receiptOf } = large;
const PART = 256 * large.KiB;
/** Checks that never end. */
const NEVER = { check: () => new Promise(() => {}), close: async () => {} };
const WAIT_OVER = { code: 'FILE_CHECK_WAIT_TIMEOUT', message: /Run the same command again/ };
/** Whether a request only asks how a file stands. */
const isQuestion = (init) => String(init?.body).includes('"operation":"check"');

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

  const clientOf = (t, extra = {}) => t.client(t.ownerKey, { pollMs: 20, largeOver: LARGE_OVER, ...extra });
  const fileOf = (t, bytes) => localFile(t.scratch, `${sha256Of(bytes).slice(0, 8)}.fwix`, bytes);
  const stored = (bytes) => store.putCreateOnly(keyOf(bytes), bytes, FWIX_TYPE);
  const receipt = async (bytes) => (await store.head(receiptOf(bytes))).status;
  /** A fetch that passes every request through `change(url, send)`. */
  const through = (change) => (url, init) => change(String(url), () => fetch(url, init));

  test('a good file: sent once, waited for, and present by its receipt; a second run sends nothing', async () => {
    const t = await server();
    const file = await fileOf(t, good);
    const stages = [];
    const onStage = (stage) => stages.push(stage);
    assert.deepEqual(await uploadFile(clientOf(t, { onStage }), file), { status: 'present', sent: good.length });
    assert.equal(await receipt(good), 'ok');
    assert.deepEqual(stages, ['uploading', 'checking']);
    assert.deepEqual(await uploadFile(clientOf(t, { onStage }), file), { status: 'present', sent: 0 });
    assert.equal(stages.length, 2, 'an accepted file is not waited for');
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

  test('questions that reach only another process: the wait ends by its own clock and says what to do', async () => {
    const other = await server();
    const slow = await server({ pool: NEVER });
    const file = await fileOf(slow, good);
    const viaOther = (url, init) => {
      if (!isQuestion(init)) return fetch(url, init);
      const headers = { ...init.headers, authorization: `Bearer ${other.ownerKey}` };
      return fetch(String(url).replace(slow.api.base, other.api.base), { ...init, headers });
    };
    const impatient = clientOf(slow, { fetch: viaOther, maxCheckMs: 300 });
    await assert.rejects(uploadFile(impatient, file), WAIT_OVER);
    assert.equal(await receipt(good), 'missing');
  });

  test('a server that stops answering: the wait ends on time, in the request and in its body', async () => {
    const slow = await server({ pool: NEVER });
    const file = await fileOf(slow, good);
    const silent = (url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    const deaf = () => new Promise(() => {}); // hears no abort either
    const bodiless = async () => new Response(new ReadableStream({}), { status: 200 });
    for (const stalled of [silent, deaf, bodiless]) {
      const stalling = (url, init) => (isQuestion(init) ? stalled(url, init) : fetch(url, init));
      const from = Date.now();
      await assert.rejects(uploadFile(clientOf(slow, { fetch: stalling, maxCheckMs: 500 }), file), WAIT_OVER);
      assert.ok(Date.now() - from < 20_000, `${Date.now() - from} ms`);
    }
  });

  test('a `present` that comes after the wait is over does not count', async () => {
    const t = await server();
    const late = async (url, init) => {
      const answer = await fetch(url, init.signal ? { ...init, signal: null } : init);
      if (!isQuestion(init)) return answer;
      const until = performance.now() + 600; // the process stands still over the deadline: no timer fires in time
      while (performance.now() < until);
      return new Response(JSON.stringify({ objects: [{ sha256: sha256Of(good), status: 'present' }] }));
    };
    const file = await fileOf(t, good);
    await assert.rejects(uploadFile(clientOf(t, { fetch: late, maxCheckMs: 500 }), file), WAIT_OVER);
  });

  test('a busy server and then silence: the question that would start the check is bounded too', async () => {
    const t = await server({ largeChecks: large.NO_CHECKS });
    let batches = 0;
    const silentLater = (url, init) => {
      if (!String(url).endsWith('/batch')) return fetch(url, init);
      batches += 1;
      return batches < 4 ? fetch(url, init) : new Promise(() => {});
    };
    const stages = [];
    const onStage = (stage) => stages.push(stage);
    const client = clientOf(t, { fetch: silentLater, maxCheckMs: 700, onStage });
    await assert.rejects(uploadFile(client, await fileOf(t, good)), WAIT_OVER);
    assert.deepEqual(stages, ['uploading', 'waiting'], 'waiting for a free check is not called checking');
  });

  test('a long transfer takes nothing from the time of the check', async () => {
    const t = await server();
    const onPart = () => new Promise((resolve) => setTimeout(resolve, 1000));
    const client = clientOf(t, { onPart, maxCheckMs: 5000 });
    const from = Date.now();
    assert.equal((await uploadFile(client, await fileOf(t, good))).status, 'present');
    assert.ok(Date.now() - from > 5000, 'the transfer alone took longer than the check may');
  });

  /** A fetch that hands each completion, after the server answered it, to `change(answer, number)`. */
  const completing = (change) => {
    let completions = 0;
    return through(async (url, send) => {
      const answer = await send();
      if (!url.endsWith('/complete')) return answer;
      completions += 1;
      return change(answer, completions);
    });
  };
  const jsonOf = (body, status = 200) => new Response(JSON.stringify(body), { status });

  test('a completion whose answer stalls, before or within its body, ends with the time of the check', async () => {
    const slow = await server({ pool: NEVER });
    const file = await fileOf(slow, good);
    const silent = () => new Promise(() => {});
    const bodiless = () => new Response(new ReadableStream({}), { status: 200 });
    for (const stalled of [silent, bodiless]) {
      store = createMemoryStore();
      slow.use(store, INDEXED_DATA);
      const from = Date.now();
      const client = clientOf(slow, { fetch: completing(stalled), maxCheckMs: 500 });
      await assert.rejects(uploadFile(client, file), WAIT_OVER);
      assert.ok(Date.now() - from < 20_000, `${Date.now() - from} ms`);
    }
  });

  test('a completion that says `present` after the time of the check does not count', async () => {
    const t = await server();
    const late = completing(() => {
      const until = performance.now() + 600; // the process stands still over the deadline: no timer fires in time
      while (performance.now() < until);
      return jsonOf({ status: 'present', created: true });
    });
    const client = clientOf(t, { fetch: late, maxCheckMs: 500 });
    await assert.rejects(uploadFile(client, await fileOf(t, good)), WAIT_OVER);
  });

  test('a lost completion and then silence: the recovery is bounded too', async () => {
    const t = await server();
    let lost = false;
    const silentAfterLoss = async (url, init) => {
      if (lost) return new Promise(() => {});
      const answer = await fetch(url, init);
      if (!String(url).endsWith('/complete')) return answer;
      lost = true;
      throw new TypeError('fetch failed');
    };
    const client = clientOf(t, { fetch: silentAfterLoss, maxCheckMs: 500 });
    await assert.rejects(uploadFile(client, await fileOf(t, good)), WAIT_OVER);
    assert.equal(lost, true);
  });

  test('a lost completion, then another client uploads: the pause ends with the time of the check', async () => {
    const t = await server();
    let lostAt = 0;
    let told = 0;
    const uploading = { sha256: sha256Of(good), status: 'uploading', retryAfter: 30 };
    const taken = async (url, init) => {
      if (lostAt > 0) {
        told += 1;
        return jsonOf({ objects: [uploading] });
      }
      const answer = await fetch(url, init);
      if (!String(url).endsWith('/complete')) return answer;
      lostAt = Date.now();
      throw new TypeError('fetch failed');
    };
    const client = clientOf(t, { fetch: taken, maxCheckMs: 8000, pollMs: undefined });
    await assert.rejects(uploadFile(client, await fileOf(t, good)), WAIT_OVER);
    const took = Date.now() - lostAt;
    assert.equal(told, 1);
    assert.ok(took < 20_000, `${took} ms: not the 30 s that the server named`);
  });

  test('a completion asked again gets no new time', async () => {
    const t = await server();
    let begun = 0;
    const twice = through(async (url, send) => {
      if (!url.endsWith('/complete')) return send();
      if (begun > 0) return new Promise(() => {});
      begun = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return new Response('', { status: 502 });
    });
    const client = clientOf(t, { fetch: twice, maxCheckMs: 4000 });
    await assert.rejects(uploadFile(client, await fileOf(t, good)), WAIT_OVER);
    const took = Date.now() - begun;
    assert.ok(took < 6500, `${took} ms: a second clock would end after 7000`);
  });

  test('parts that have to be sent again begin a new time for the check', async () => {
    const t = await server();
    const parts = Math.ceil(good.length / PART);
    let refused = 0;
    const forgetful = through((url, send) => {
      if (!url.endsWith('/complete') || refused > 0) return send();
      refused += 1;
      const error = { code: 'UPLOAD_INCOMPLETE', message: 'Send the last part first.', nextPart: parts };
      return Promise.resolve(jsonOf({ error }, 409));
    });
    const onPart = () => refused > 0 && new Promise((resolve) => setTimeout(resolve, 6000));
    const client = clientOf(t, { fetch: forgetful, onPart, maxCheckMs: 5000 });
    assert.equal((await uploadFile(client, await fileOf(t, good))).status, 'present');
    assert.equal(refused, 1);
  });

  test('a completion that knows nothing of the check is not called a busy server', async () => {
    const t = await server();
    const unknowing = completing(() => jsonOf({ status: 'unverified', created: false }));
    const stages = [];
    const onStage = (stage) => stages.push(stage);
    const client = clientOf(t, { fetch: unknowing, onStage });
    assert.equal((await uploadFile(client, await fileOf(t, good))).status, 'present');
    // The real completion started the check, which may be over before the client asks again.
    assert.equal(stages.includes('waiting'), false, stages.join());
  });

  test('a completion whose check ended without a verdict: its code and message, and no new check', async () => {
    const t = await server();
    let after = 0;
    let completed = false;
    const unfinished = { status: 'unverified', code: 'CHECK_UNFINISHED', message: 'out of time here', created: false };
    const ending = async (url, init) => {
      if (completed) after += 1;
      const answer = await fetch(url, init);
      if (!String(url).endsWith('/complete')) return answer;
      completed = true;
      return jsonOf(unfinished);
    };
    const stages = [];
    const onStage = (stage) => stages.push(stage);
    const client = clientOf(t, { fetch: ending, onStage });
    const error = { status: 503, code: 'CHECK_UNFINISHED', message: /out of time here/ };
    await assert.rejects(uploadFile(client, await fileOf(t, good)), error);
    assert.deepEqual([after, stages], [0, ['uploading']]);
  });

  test('a busy server: the client comes back when the completion says', async () => {
    const t = await server();
    const busy = { status: 'unverified', code: 'FILE_CHECK_BUSY', message: 'busy', retryAfter: 1, created: true };
    const at = {};
    const told = async (url, init) => {
      if (at.completed) at.asked ??= Date.now();
      const answer = await fetch(url, init);
      if (!String(url).endsWith('/complete')) return answer;
      at.completed = Date.now();
      return jsonOf(busy);
    };
    const stages = [];
    const onStage = (stage) => stages.push(stage);
    const client = clientOf(t, { fetch: told, onStage, pollMs: undefined });
    assert.equal((await uploadFile(client, await fileOf(t, good))).status, 'present');
    // The real completion started the check, which may be over before the client comes back.
    assert.deepEqual(stages.slice(0, 2), ['uploading', 'waiting']);
    const paused = at.asked - at.completed;
    assert.ok(paused >= 990 && paused < 4500, `${paused} ms, not the 5 s of a server that says nothing`);
  });

  test('a connection lost within the answer: the completion and a question are recovered', async () => {
    const t = await server();
    const cut = { complete: 0, question: 0 };
    const cutting = async (url, init) => {
      const answer = await fetch(url, init);
      const which = String(url).endsWith('/complete') ? 'complete' : isQuestion(init) && 'question';
      if (!which || cut[which] > 0) return answer;
      cut[which] += 1;
      const text = await answer.text();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text.slice(0, 10)));
        },
        pull: (controller) => controller.error(new TypeError('terminated')),
      });
      return new Response(body, { status: 200 });
    };
    const sent = await uploadFile(clientOf(t, { fetch: cutting }), await fileOf(t, good));
    assert.deepEqual(
      [sent, cut],
      [
        { status: 'present', sent: good.length },
        { complete: 1, question: 1 },
      ],
    );
  });

  test('a whole answer that is not of the upload API is an error, not a lost one', async () => {
    const t = await server();
    let completions = 0;
    const page = through((url, send) => {
      if (!url.endsWith('/complete')) return send();
      completions += 1;
      return Promise.resolve(new Response('{"status": "pres', { status: 200 }));
    });
    const malformed = { code: 'UPLOAD_UNEXPECTED_ANSWER' };
    await assert.rejects(uploadFile(clientOf(t, { fetch: page }), await fileOf(t, good)), malformed);
    assert.equal(completions, 1);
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
      if (!isQuestion(init) || failed >= 3) return fetch(url, init);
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
    let dead = false;
    const dies = through(async (url, send) => {
      if (!dead) {
        const answer = await send();
        if (!url.endsWith('/complete')) return answer;
      }
      dead = true; // from here on no request reaches the server and no answer the client
      throw new TypeError('killed');
    });
    await assert.rejects(uploadFile(clientOf(t, { fetch: dies }), file), { code: 'UPLOAD_ANSWER_LOST' });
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

  test('asset add of a large file the store has: hashed, not checked here again, nothing sent', async () => {
    const t = await startUploadApi({ partBytes: 16 * MiB });
    const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-large-again-'));
    try {
      t.use(store, INDEXED_DATA);
      await mkdir(path.join(root, '.git'));
      const file = path.join(root, 'games.fwix');
      const bytes = indexedFileOfSize(64 * MiB + 1);
      await writeFile(file, bytes);
      const stages = [];
      const client = { ...t.client(), pollMs: 100, onStage: (stage) => stages.push(stage) };
      assert.equal((await addAsset(client, file)).sent, bytes.length);
      assert.deepEqual(stages.splice(0), ['hashing', 'checking-here', 'uploading', 'checking']);
      assert.equal((await addAsset(client, file)).sent, 0);
      assert.deepEqual(stages, ['hashing'], 'a receipt of the server is worth more than a check here');
    } finally {
      await t.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test('asset status tells a file that is not accepted; a push with its pointer alone has it checked', async () => {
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
