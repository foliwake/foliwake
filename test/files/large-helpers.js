// Large indexed files for the tests (src/files/check-format.ts isLargeStream), kept small: the routes get a lower size
// from which a file is large, so a file of some megabytes takes the same path as one of gigabytes.
import { Readable } from 'node:stream';

import { FWIX_TYPE, indexedFile } from './indexed-helpers.js';
import { batch, request, sha256Of } from './upload-helpers.js';

export const KiB = 1024;
/** Files over this are large in these tests. */
export const LARGE_OVER = 512 * KiB;

/** A valid indexed file larger than LARGE_OVER: about `megabytes` MB of random payloads. */
export const largeFile = (megabytes = 1) => indexedFile({ records: Math.ceil(megabytes * 110), payloadBytes: 10_000 });

/** Checks of large files that never start: what a server says of a file that nobody checks. */
export const NO_CHECKS = { start: () => 'busy', known: () => null };

export const declaredOf = (bytes) => ({ sha256: sha256Of(bytes), bytes: bytes.length, ext: 'fwix' });
export const keyOf = (bytes) => `media/${sha256Of(bytes)}.fwix`;
export const receiptOf = (bytes) => `file-facts/v1/${sha256Of(bytes)}.json`;
export const pointerOf = (bytes) => ({ sha256: sha256Of(bytes), bytes: bytes.length, type: FWIX_TYPE });

/** What NO_CHECKS makes of a stored file that was asked to be checked. */
export const NOT_CHECKED = {
  status: 'unverified',
  code: 'FILE_CHECK_BUSY',
  message: 'The file is stored; another large file is being checked first. Ask again later.',
  retryAfter: 5,
};

/** The answer of a batch about one file. */
export async function asked(t, bytes, operation = 'check') {
  const { status, body } = await batch(t, [declaredOf(bytes)], t.ownerKey, operation);
  if (status !== 200) throw new Error(`batch: ${status} ${JSON.stringify(body)}`);
  return body.objects[0];
}

/** Sends every part of the file into the session of a batch answer; its address. */
export async function sendParts(t, bytes) {
  const { upload } = await asked(t, bytes, 'upload');
  const { href, partBytes, parts } = upload;
  for (let n = upload.nextPart; n <= parts; n += 1) {
    const body = bytes.subarray((n - 1) * partBytes, n * partBytes);
    const headers = { 'x-part-sha256': sha256Of(body) };
    const sent = await request(t, `${href}/parts/${n}`, { method: 'PUT', headers, body });
    if (sent.status !== 200) throw new Error(`part ${n}: ${sent.status} ${await sent.text()}`);
    await sent.arrayBuffer();
  }
  return href;
}

/** The status and JSON body of a completion. */
export async function completed(t, href) {
  const response = await request(t, `${href}/complete`, { method: 'POST' });
  return { status: response.status, body: await response.json() };
}

/** The status and the body (bytes) or error code of an authenticated download. */
export async function downloaded(t, bytes) {
  const response = await request(t, `${sha256Of(bytes)}.fwix`);
  if (response.ok) return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  return { status: response.status, code: (await response.json()).error.code };
}

/** A store with one method of it passed through `change(call, args)`. */
export const withMethod = (store, name, change) => ({ ...store, [name]: (...args) => change(store[name], args) });

/** A stored object that reads as `size` bytes long without holding them. */
export function sizedObject(store, key, size) {
  const isIt = (asked) => asked === key;
  const body = () => Readable.toWeb(Readable.from([Buffer.alloc(16)]));
  return {
    ...store,
    head: async (asked) => (isIt(asked) ? { status: 'ok', size, token: 't' } : store.head(asked)),
    getStream: async (asked, options) =>
      isIt(asked) ? { status: 'ok', size, stream: body(), token: 't' } : store.getStream(asked, options),
  };
}
