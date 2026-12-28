// Files that are only downloaded (docs/contracts/media-catalog.md §8.1), at everything that answers a request for a
// stored file: responders × authored content × methods. A browser would show or run each content if an answer let it.
// So a responder either sends the bytes under the one policy, whole, by range, for headers, as 304 and from a cache,
// or it refuses and reads nothing. Another spelling or extension of the address names no such file anywhere.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { RESPONDERS } from '../helpers/download-responders.js';
import { PUBLISHED, assertNotSent, assertPolicy } from '../helpers/download-site.js';
import { cleanupAll } from '../publish/helpers.js';

const T = { timeout: 120_000 };
const FILES = Object.entries(PUBLISHED);

after(cleanupAll);

/** The other names somebody might try for the bytes of `file`: other spellings, and the extension the author had. */
const otherNames = (file, ext) =>
  ['FWDL', 'Fwdl', ext, ext.toUpperCase()].map((extension) => `/media/${file.hash}.${extension}`);

/** The address under an asset prefix, which every origin takes for the same file. */
const prefixed = (pathname) => `/news/_fw${pathname}`;

const CACHED = 'HIT';

async function assertSentWhole(ask, file, what) {
  const answer = await ask(file.path);
  assert.equal(answer.status, 200, what);
  assertPolicy(answer, what);
  assert.ok(answer.body.equals(file.bytes), `${what}: the bytes as stored`);
  assert.equal(answer.headers['content-length'], String(file.bytes.length), what);
  return answer;
}

/** GET twice, HEAD, one range, and a browser that has the file already; from a cache too, where there is one. */
async function assertSent({ ask, caches }, file, what) {
  const cached = caches ? CACHED : undefined;
  await assertSentWhole(ask, file, `${what} GET`);
  const again = await assertSentWhole(ask, file, `${what} GET again`);
  assert.equal(again.headers['x-cache'], cached, what);

  const head = await ask(file.path, { method: 'HEAD' });
  assert.equal(head.status, 200, `${what} HEAD`);
  assertPolicy(head, `${what} HEAD`);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['x-cache'], cached, what);

  const part = await ask(file.path, { headers: { Range: 'bytes=2-9' } });
  assert.equal(part.status, 206, `${what} range`);
  assertPolicy(part, `${what} range`);
  assert.equal(part.headers['content-range'], `bytes 2-9/${file.bytes.length}`);
  assert.ok(part.body.equals(file.bytes.subarray(2, 10)));

  const beyond = await ask(file.path, { headers: { Range: 'bytes=999999-' } });
  assert.equal(beyond.status, 416, `${what} range beyond the end`);
  assertPolicy(beyond, `${what} 416`);
  assert.equal(beyond.headers['content-range'], `bytes */${file.bytes.length}`);
  assert.match(beyond.headers['cache-control'], /^no-store/);
  assert.equal(beyond.body.length, 0);

  const unchanged = await ask(file.path, { headers: { 'If-None-Match': file.etag } });
  assert.equal(unchanged.status, 304, `${what} 304`);
  assertPolicy(unchanged, `${what} 304`);
  assert.equal(unchanged.body.length, 0);
  assert.equal(unchanged.headers['x-cache'], cached, what);
}

/** The files API: GET only, always whole. */
async function assertSentWholeOnly(ask, file, what) {
  await assertSentWhole(ask, file, `${what} GET`);
  const ranged = await ask(file.path, { headers: { Range: 'bytes=2-9' } });
  assert.equal(ranged.status, 200, `${what}: Range is ignored`);
  assertPolicy(ranged, `${what} range`);
  assert.ok(ranged.body.equals(file.bytes));
  assertNotSent(await ask(file.path, { method: 'HEAD' }), file.bytes, `${what} HEAD`);
}

const REFUSED = [
  { method: 'GET' },
  { method: 'HEAD' },
  { method: 'GET', headers: { Range: 'bytes=2-9' } },
  { method: 'GET', headers: { 'If-None-Match': '*' } },
];

/** Refused at every address in its own way, and never read. */
async function assertRefusedUnread({ ask, reads }, addresses, bytes, what) {
  const before = reads.length;
  for (const address of addresses) {
    for (const options of REFUSED) {
      assertNotSent(await ask(address, options), bytes, `${what} ${address} ${JSON.stringify(options)}`);
    }
  }
  assert.deepEqual(reads.slice(before), [], `${what}: refused before it was read`);
}

async function assertRefused({ ask, status, reads }, file, what) {
  for (const options of REFUSED) {
    const named = `${what} ${JSON.stringify(options)}`;
    const answer = await ask(file.path, options);
    assert.equal(answer.status, status, named);
    assertNotSent(answer, file.bytes, named);
  }
  assert.deepEqual(reads, [], `${what}: refused before it was read`);
}

/** Under an asset prefix: the same file where files are sent, and refused unread everywhere else. */
async function assertSamePrefixed(responder, file, what) {
  const address = prefixed(file.path);
  if (responder.answer !== 'sends') return assertRefusedUnread(responder, [address], file.bytes, what);
  await assertSentWhole(responder.ask, { ...file, path: address }, what);
  const head = await responder.ask(address, { method: 'HEAD' });
  assert.equal(head.status, 200, what);
  assertPolicy(head, `${what} HEAD`);
}

const CHECKS = {
  sends: assertSent,
  sendsWhole: ({ ask }, file, what) => assertSentWholeOnly(ask, file, what),
  refuses: assertRefused,
};

for (const [name, start] of Object.entries(RESPONDERS)) {
  describe(name, T, () => {
    let responder;
    before(async () => {
      responder = await start();
    });
    after(() => responder?.close());

    for (const [ext, file] of FILES) {
      test(`${ext} content at its address`, () => CHECKS[responder.answer](responder, file, `${name} ${ext}`));

      test(`${ext} content at its address under an asset prefix`, () =>
        assertSamePrefixed(responder, file, `${name} ${ext} prefixed`));

      test(`${ext} content by another spelling or extension: not sent, nothing read`, async () => {
        const before = responder.reads.length;
        const names = otherNames(file, ext);
        for (const pathname of [...names, ...names.map(prefixed)]) {
          for (const method of ['GET', 'HEAD']) {
            assertNotSent(await responder.ask(pathname, { method }), file.bytes, `${name} ${method} ${pathname}`);
          }
        }
        assert.deepEqual(responder.reads.slice(before), []);
      });
    }
  });
}

describe('the dev servers', T, () => {
  const { hash, path: address, bytes } = PUBLISHED.html;
  const OTHERS = [`/media/${hash}.%66wdl`, `/news/_FW${address}`, `${address}/`, `/files${address}`];
  const REFUSED_AT = { 'foliwake dev': [address, ...OTHERS], 'foliwake dev --remote': OTHERS };
  for (const [name, refusedAt] of Object.entries(REFUSED_AT)) {
    test(`${name}: no other spelling of the address gives the file, whatever its query`, async () => {
      const responder = await RESPONDERS[name]();
      try {
        const addresses = refusedAt.flatMap((path) => [path, `${path}?w=320`]);
        await assertRefusedUnread(responder, addresses, bytes, name);
      } finally {
        await responder.close();
      }
    });
  }
});
