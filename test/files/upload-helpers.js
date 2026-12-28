// Shared fixtures of the upload route tests (src/http/files-routes.ts): an API listener over a fake runtime whose
// one site `acme` uses a store the test chooses, keys for an admin and an author, and files to upload.
import '../isolate-ledger.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { newFilesLimits } from '../../dist/http/files-limits.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { keyFor, startTestApi } from '../http/helpers.js';

export const MiB = 1024 * 1024;
export const AUTHOR = 'author@example.com';

/** Site settings: text allowed, audio up to its 200 MB ceiling, GeoJSON up to its 50 MB ceiling. */
export const SETTINGS = resolveDataSettings({
  files: { allow: ['text'], limits: { audio: { maxBytes: 200 * MiB }, geojson: { maxBytes: 50 * MiB } } },
});

export const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** MP3-looking bytes (an ID3 head) of `size` bytes. */
export function mp3Bytes(size) {
  const bytes = randomBytes(size);
  bytes.write('ID3', 0, 'latin1');
  return bytes;
}

/** A listener over `site()`, the site the test sets, with parts of `partBytes`; keys of the owner and an author. */
export async function startUploadApi({ partBytes = MiB, now, checkPool, largeOver, largeChecks, originalBodies } = {}) {
  const state = { site: null, now: now ?? Date.now };
  const setup = (accounts) => {
    const author = accounts.store.createAccount({ email: AUTHOR });
    accounts.store.setMembership('default', author.id, { role: 'author' });
  };
  const files = { fileSiteOf: async () => state.site, partBytes, checkPool, largeOver, now: () => state.now() };
  if (largeChecks) files.largeChecks = largeChecks;
  if (originalBodies) files.limits = newFilesLimits(originalBodies);
  const api = await startTestApi({ setup, files });
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'foliwake-upload-scratch-'));
  const ownerKey = await keyFor(api);
  const authorKey = await keyFor(api, AUTHOR);
  return {
    api,
    state,
    scratch,
    ownerKey,
    authorKey,
    /** Sets the site's store (and settings) for the next requests. */
    use(store, settings = SETTINGS, scratchDir = scratch, more = {}) {
      state.site = { id: 'acme', store, storage: 'test-storage', settings, scratchDir, ...more };
    },
    client: (token = ownerKey, extra = {}) => ({ origin: api.base, site: 'acme', token, ...extra }),
    async close() {
      await api.close();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

/** Writes `bytes` to a file in `dir`; the file as the client declares it. */
export async function localFile(dir, name, bytes, ext = path.extname(name).slice(1)) {
  const file = path.join(dir, name);
  await writeFile(file, bytes);
  return { path: file, sha256: sha256Of(bytes), bytes: bytes.length, ext };
}

/** A request to the routes with the key as bearer. */
export function request(t, route, { token = t.ownerKey, method = 'GET', headers = {}, body } = {}) {
  const url = route.startsWith('http') ? route : `${t.api.base}/api/sites/acme/files/${route}`;
  return fetch(url, { method, headers: { authorization: `Bearer ${token}`, ...headers }, body });
}

/** POST …/batch with these objects; the parsed answer and the status. */
export async function batch(t, objects, token = t.ownerKey, operation = 'upload') {
  const body = JSON.stringify({ operation, objects });
  const response = await request(t, 'batch', {
    token,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  return { status: response.status, body: await response.json() };
}

/** The keys of the store's writes in its log. */
export const writesOf = (store) =>
  store.log.filter(([op]) => !['get', 'head', 'getStream'].includes(op)).map(([op, key]) => `${op} ${key}`);
