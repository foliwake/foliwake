// The part of the upload client every caller shares (src/files/upload/client-run.ts), over a server made of answers:
// which files it knows to be checked after they are stored, that a completion that never answers ends with the time of
// that check, when it tells the address of an upload and how much the server has, and which refusals it waits out.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FILE_KINDS } from '../../dist/files/kinds.js';
import { WHOLE_VALIDATION_MAX } from '../../dist/files/limits.js';
import { CHECKED_IN_PIECES, isCheckedLater } from '../../dist/files/upload/checked-later.js';
import { busyPauseOf } from '../../dist/files/upload/busy.js';
import { runUpload } from '../../dist/files/upload/client-run.js';

const HREF = '/api/sites/acme/media/files/uploads/up_1';
const PART = 64;
const SHA = 'a'.repeat(64);

test('the files a client knows to be checked later are those of the registry', () => {
  const inPieces = FILE_KINDS.filter(({ id }) => id !== 'image')
    .flatMap(({ formats }) => formats)
    .filter(({ validate }) => validate === 'stream');
  assert.deepEqual([...CHECKED_IN_PIECES].sort(), inPieces.map(({ ext }) => ext.slice(1)).sort());
  assert.equal(isCheckedLater({ sha256: SHA, bytes: WHOLE_VALIDATION_MAX, ext: 'mp4' }), false);
  assert.equal(isCheckedLater({ sha256: SHA, bytes: WHOLE_VALIDATION_MAX + 1, ext: 'mp4' }), true);
  assert.equal(isCheckedLater({ sha256: SHA, bytes: WHOLE_VALIDATION_MAX + 1, ext: 'zip' }), false);
});

const json = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const never = () => new Promise(() => {});

/** An upload of `bytes` bytes in parts of 64; `complete` and `status` answer these requests. */
function uploading(bytes, { complete = async () => json({ status: 'present' }), status } = {}) {
  const parts = Math.ceil(bytes / PART);
  const seen = [];
  let taken = 0;
  const batch = () => {
    const upload = { href: HREF, partBytes: PART, nextPart: 1, parts, expiresAt: '' };
    return json({ objects: [{ sha256: SHA, status: 'missing', upload }] });
  };
  const fetch = async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/batch')) return batch();
    if (pathname.endsWith('/complete')) return complete();
    if (init.method === 'PUT') taken += 1;
    else if (status) return status(init.signal);
    return json({ nextPart: taken + 1 });
  };
  const options = {
    origin: 'https://foliwake.example',
    site: 'acme',
    purpose: 'catalog',
    fetch,
    pollMs: 5,
    largeOver: 100,
    maxCheckMs: 200,
    sha256: () => SHA,
    onSession: (href) => seen.push(href),
    onTaken: (held) => seen.push(held),
  };
  const file = { sha256: SHA, bytes, ext: 'fwix', name: 'a.fwix', read: async (_at, length) => new Uint8Array(length) };
  return { seen, run: (more = {}) => runUpload({ ...options, ...more }, file) };
}

const SILENT = {
  'never answers': never,
  'never ends its answer': async () => new Response(new ReadableStream({ pull: never }), { status: 200 }),
};
for (const [what, complete] of Object.entries(SILENT)) {
  test(`a completion that ${what} ends with the time of the check`, { timeout: 5000 }, async () => {
    await assert.rejects(uploading(150, { complete }).run(), { code: 'FILE_CHECK_WAIT_TIMEOUT' });
  });
}

test('the bytes the server has are told, never more than the file has', async () => {
  const { seen, run } = uploading(150);
  assert.deepEqual(await run(), { status: 'present', sent: 150 });
  assert.deepEqual(seen, [HREF, 0, 64, 128, 150]);
});

test(
  'the address of an upload is known before the first question about it, which may be stopped',
  { timeout: 5000 },
  async () => {
    const stop = new AbortController();
    // As fetch does: a request ends when its signal is aborted, and only then.
    const status = (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        stop.abort(new Error('stopped'));
      });
    const { seen, run } = uploading(150, { status });
    await assert.rejects(run({ signal: stop.signal }), /^Error: stopped$/);
    assert.deepEqual(seen, [HREF]);
  },
);

test('a server that is busy, or a limit of a minute, passes; any other refusal does not', () => {
  assert.equal(busyPauseOf('RATE_LIMITED'), 15);
  assert.equal(busyPauseOf('FILE_UPLOADS_BUSY'), 5);
  assert.equal(busyPauseOf('CONTENT_DATA_INVALID'), null);
});
