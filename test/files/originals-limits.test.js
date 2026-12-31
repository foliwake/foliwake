// What bounds an image original (src/files/upload/originals.ts, body-budget.ts): the site's image limit and the
// largest original a whole check holds, an installation ceiling above it still loading; the budget of bodies held
// at once (a request over it is refused before its body is read, 503 with Retry-After, and its bytes are given back
// however a request ends); who may upload; and the create-only write under a stored different object, two identical
// uploads at once and a create whose answer was lost.
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { BodyBudget } from '../../dist/files/upload/body-budget.js';
import { ORIGINAL_MAX_BYTES, declareOriginal } from '../../dist/files/upload/originals.js';
import { installationFileProblems } from '../../dist/sites/file-limits.js';
import { engineRemoteCaller as createRemoteCaller } from '../helpers/engine-caller.js';
import { put, receiptOf, solid } from './originals-helpers.js';
import { MiB, sha256Of, startUploadApi, writesOf } from './upload-helpers.js';

const BUDGET_BYTES = 100_000;
const SHA = 'ab'.repeat(32);

/** A PUT whose headers are sent at once and whose body is written only by `send()`; `answer` settles with it. */
function heldPut(t, { sha256 = SHA, bytes, files = 'files', ext = 'png' }) {
  const url = new URL(`${t.api.base}/api/sites/acme/${files}/${sha256}.${ext}`);
  const headers = { authorization: `Bearer ${t.ownerKey}`, 'content-length': String(bytes) };
  const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: 'PUT', headers });
  const answer = new Promise((resolve) => {
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', () => resolve(null));
  });
  req.flushHeaders();
  return { req, answer, send: (body) => req.end(body), cut: () => req.destroy() };
}

async function until(condition, what) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('limits of image originals', { timeout: 120_000 }, () => {
  let t;
  let store;
  const budget = new BodyBudget(BUDGET_BYTES);
  before(async () => (t = await startUploadApi({ partBytes: 64 * 1024, originalBodies: budget })));
  after(async () => t.close());
  beforeEach(() => {
    store = createMemoryStore();
    t.use(store);
  });

  test("over the site's image limit, refused and nothing stored", async () => {
    t.use(store, { allow: [], maxReleaseBytes: MiB, limits: { image: { maxBytes: 1000 } } });
    const { status, body } = await put(t, await solid(64, 64).png({ compressionLevel: 0 }).toBuffer(), 'png');
    assert.equal(status, 422);
    assert.equal(body.error.code, 'CONTENT_DATA_TOO_LARGE');
    assert.deepEqual(writesOf(store), []);
  });

  test('an installation image ceiling above the largest original still loads; an original is held to it', () => {
    assert.equal(ORIGINAL_MAX_BYTES, 64 * MiB);
    assert.deepEqual(installationFileProblems({ limits: { image: { maxBytes: 80 * MiB } } }), []);
    const settings = { allow: [], maxReleaseBytes: MiB, limits: { image: { maxBytes: 80 * MiB } } };
    const over = declareOriginal(settings, { sha256: SHA, bytes: 70 * MiB, ext: 'png' });
    assert.equal(over.ok, false);
    assert.equal(over.refusal.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(over.refusal.message, /at most 64 MB/);
    assert.equal(declareOriginal(settings, { sha256: SHA, bytes: 60 * MiB, ext: 'png' }).ok, true);
  });

  test('a declared size over the largest original is refused before any byte of the body', async () => {
    t.use(store, { allow: [], maxReleaseBytes: MiB, limits: { image: { maxBytes: 80 * MiB } } });
    const held = heldPut(t, { bytes: 70 * MiB });
    const answer = await held.answer;
    held.cut();
    assert.equal(answer.status, 422);
    assert.equal(JSON.parse(answer.body).error.code, 'CONTENT_DATA_TOO_LARGE');
  });

  test('the budget of bodies: a second original waits outside it, refused before its body is read', async () => {
    const first = heldPut(t, { bytes: 80_000 });
    first.req.write(Buffer.alloc(100));
    await until(() => budget.heldBytes === 80_000, 'the first body to be admitted');
    const second = heldPut(t, { sha256: 'cd'.repeat(32), bytes: 80_000 });
    const refused = await second.answer; // no byte of its body was sent
    second.cut();
    assert.equal(refused.status, 503);
    assert.equal(refused.headers['retry-after'], '5');
    assert.equal(JSON.parse(refused.body).error.code, 'FILE_UPLOADS_BUSY');
    first.cut();
    await until(() => budget.heldBytes === 0, 'a cut request to give its bytes back');
    const png = await solid(20, 20).png().toBuffer();
    assert.equal((await put(t, png, 'png')).status, 200, 'the budget is free again');
    assert.equal(budget.heldBytes, 0, 'a stored original gives its bytes back');
  });

  const ANY_FILE = [
    { files: 'media/files', ext: 'fwdl' },
    { files: 'media/files', ext: 'csv' },
    { files: 'media/files', ext: 'png' },
    { files: 'files', ext: 'mp3' },
  ];
  for (const kind of ANY_FILE) {
    test(`the same budget holds a whole .${kind.ext} sent to ${kind.files}, with a sign-in key`, async () => {
      const first = heldPut(t, { bytes: 60_000, ...kind });
      await until(() => budget.heldBytes === 60_000, 'the body to be admitted');
      for (const other of ANY_FILE) {
        const next = heldPut(t, { sha256: 'cd'.repeat(32), bytes: 60_000, ...other });
        const refused = await next.answer;
        next.cut();
        assert.deepEqual([refused.status, refused.headers['retry-after']], [503, '5'], other.ext);
        assert.equal(JSON.parse(refused.body).error.code, 'FILE_UPLOADS_BUSY');
      }
      first.cut();
      await until(() => budget.heldBytes === 0, 'the cut request to give its bytes back');
    });
  }

  test('a refused original gives its bytes back too', async () => {
    assert.equal((await put(t, Buffer.from('not an image at all'), 'png')).status, 422);
    assert.equal(budget.heldBytes, 0);
  });

  test('one original larger than the whole budget is taken alone', async () => {
    const small = new BodyBudget(10);
    const release = small.reserve(1000);
    assert.ok(release, 'taken while nothing else is held');
    assert.equal(small.reserve(1), null, 'nothing beside it');
    release();
    release();
    assert.equal(small.heldBytes, 0, 'a release counts once');
  });

  test('an author may upload an original; a CI key of the site may not', async () => {
    const png = await solid(9, 9).png().toBuffer();
    assert.equal((await put(t, png, 'png', { token: t.authorKey })).status, 200);
    const core = createRemoteCaller({ origin: t.api.base, token: t.ownerKey });
    const ci = await core.account.keys.create({ sites: ['acme'], label: 'pipeline' });
    const other = await solid(10, 10).png().toBuffer();
    const { status } = await put(t, other, 'png', { token: ci.key });
    assert.equal(status, 403, 'a signed-in key without files.write');
    assert.ok(!store.keys().includes(`private/${sha256Of(other)}.png`));
  });

  test('other bytes stored under the key refuse the upload; no receipt names them', async () => {
    const png = await solid(12, 12).png().toBuffer();
    const sha = sha256Of(png);
    await store.putCreateOnly(`private/${sha}.png`, Buffer.from('other bytes'), 'image/png');
    const { status, body } = await put(t, png, 'png');
    assert.equal(status, 500);
    assert.equal(body.error.code, 'STORE_INTEGRITY');
    assert.equal(await receiptOf(store, sha), null);
  });

  test('two identical uploads at once: both present, one of them created', async () => {
    const png = await solid(14, 14).png().toBuffer();
    const answers = await Promise.all([put(t, png, 'png'), put(t, png, 'png')]);
    assert.deepEqual(
      answers.map(({ status }) => status),
      [200, 200],
    );
    assert.deepEqual(answers.map(({ body }) => body.created).sort(), [false, true]);
    assert.ok((await receiptOf(store, sha256Of(png))).checked[0].facts);
  });

  test('a create whose answer was lost is resolved by reading back: present, with its receipt', async () => {
    const png = await solid(16, 16).png().toBuffer();
    const key = `private/${sha256Of(png)}.png`;
    store.injectFault({ op: 'putCreateOnly', key, when: 'after', kind: 'ambiguous' });
    const { status, body } = await put(t, png, 'png');
    assert.equal(status, 200);
    assert.equal(body.status, 'present');
    assert.deepEqual((await store.get(key)).body, png);
    assert.ok((await receiptOf(store, sha256Of(png))).checked[0].facts);
  });
});
