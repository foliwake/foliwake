// The upload client (src/files/upload/client.ts) against answers that are not the upload API's: an upload address on
// another origin never gets the key, and a 200 that does not say the file is stored is no success.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { uploadFile } from '../../dist/files/upload/client.js';
import { sha256Of } from './upload-helpers.js';

const ORIGIN = 'https://files.example';
const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-upload-client-'));
after(() => rm(dir, { recursive: true, force: true }));

const SMALL = Buffer.from('ID3 small file');
const SMALL_SHA256 = sha256Of(SMALL);

async function smallFile() {
  const bytes = SMALL;
  const file = path.join(dir, 'small.mp3');
  await writeFile(file, bytes);
  return { path: file, sha256: sha256Of(bytes), bytes: bytes.length, ext: 'mp3' };
}

/** A fetch that answers the batch check with `upload` and every other request with `other`; requests are kept. */
function scripted(upload, other, sha256 = SMALL_SHA256) {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url: String(url), authorization: init.headers.authorization });
    if (String(url).endsWith('/files/batch')) {
      const objects = [upload === 'present' ? { sha256, status: 'present' } : { sha256, status: 'missing', upload }];
      return new Response(JSON.stringify({ objects }), { headers: { 'content-type': 'application/json' } });
    }
    return other();
  };
  return { fetch, seen };
}

test('an upload address on another origin is refused before the key goes there', async () => {
  const { fetch, seen } = scripted(
    { href: 'https://elsewhere.example/upload', method: 'PUT' },
    () => new Response('{}'),
  );
  const options = { origin: ORIGIN, site: 'acme', token: 'fwk_secret', fetch };
  await assert.rejects(uploadFile(options, await smallFile()), { code: 'UPLOAD_FOREIGN_ADDRESS' });
  assert.ok(seen.every((request) => request.url.startsWith(ORIGIN)));
});

test('a 200 that is a web page, or JSON without "present", is no success', async () => {
  const upload = { href: `${ORIGIN}/api/sites/acme/files/x.mp3`, method: 'PUT' };
  const page = scripted(upload, () => new Response('<html>proxy</html>', { headers: { 'content-type': 'text/html' } }));
  const options = { origin: ORIGIN, site: 'acme', token: 'fwk_secret' };
  await assert.rejects(uploadFile({ ...options, fetch: page.fetch }, await smallFile()), {
    code: 'UPLOAD_UNEXPECTED_ANSWER',
  });
  const other = scripted(upload, () => new Response('{"ok":true}'));
  await assert.rejects(uploadFile({ ...options, fetch: other.fetch }, await smallFile()), {
    code: 'UPLOAD_UNEXPECTED_ANSWER',
  });
});

test('an answer about another file is no success', async () => {
  const { fetch } = scripted('present', () => new Response('{}'), sha256Of(Buffer.from('another file')));
  const options = { origin: ORIGIN, site: 'acme', token: 'fwk_secret', fetch };
  await assert.rejects(uploadFile(options, await smallFile()), { code: 'UPLOAD_UNEXPECTED_ANSWER' });
});

test('an upload action of no known shape (session fields with a method) is no success', async () => {
  const upload = { href: `${ORIGIN}/x`, method: 'POST', partBytes: 64, nextPart: 1, parts: 1 };
  const { fetch } = scripted(upload, () => new Response('{}'));
  const options = { origin: ORIGIN, site: 'acme', token: 'fwk_secret', fetch };
  await assert.rejects(uploadFile(options, await smallFile()), { code: 'UPLOAD_UNEXPECTED_ANSWER' });
});
