// A site with files on both sides of the 8 MiB above which an indexed file is sent in parts only
// (releases-delivery.md §8.6.8), as records and objects in a memory store: live, its preview, one branch preview, and
// a file that only the preview lists under the older `preview/media/` key. Origins do not parse the files, so their
// bytes are random.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';

import { branchLabel, branchRefKey, selectionKey } from '@foliwake/release-formats/branches';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { releaseObjects } from '../origin-streaming/fake-s3.mjs';

export const MiB = 1_048_576;
export const WHOLE_LIMIT = 8 * MiB;
export const LONGEST_RANGE = 2 * MiB;
export const FWIX_TYPE = 'application/vnd.foliwake.fwix';
export const BRANCH_HOST = `${branchLabel('feature')}.localhost`;

const SELECTION = `sel_${'4'.repeat(32)}`;

function mediaFile(size, extension = 'fwix') {
  const bytes = randomBytes(size);
  const hash = createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    size,
    hash,
    etag: `"${hash}"`,
    key: `media/${hash}.${extension}`,
    path: `/media/${hash}.${extension}`,
  };
}

/** One byte over the limit; exactly at it; another kind over it; and a large file of an older preview. */
export function rangesOnlyFiles() {
  return {
    large: mediaFile(WHOLE_LIMIT + 1),
    small: mediaFile(WHOLE_LIMIT),
    audio: mediaFile(WHOLE_LIMIT + 1, 'mp3'),
    legacy: mediaFile(WHOLE_LIMIT + 1),
  };
}

const branchRecords = (code) => ({
  [branchRefKey(branchLabel('feature'))]: { branch: 'feature', generation: 1, selection: SELECTION },
  [selectionKey(branchLabel('feature'), SELECTION)]: { branch: 'feature', code_release: code, parent: null },
});

/** The store of that site. */
export async function rangesOnlyStore({ large, small, audio, legacy }) {
  const store = createMemoryStore();
  const put = (key, bytes) => store.putCreateOnly(key, bytes);
  const published = [large, small, audio].map(({ key }) => key);
  const live = releaseObjects({ mediaKeys: published });
  const legacyKey = `preview/${legacy.key}`;
  const preview = releaseObjects({ mediaKeys: [...published, legacyKey] });
  for (const [key, { bytes }] of Object.entries(live.objects)) await put(key, bytes);
  for (const [key, { bytes }] of Object.entries(preview.objects)) {
    if (key.startsWith('refs/')) await put('refs/preview.json', bytes);
    else if (!key.startsWith('code-releases/')) await put(`preview/${key}`, bytes);
  }
  for (const [key, record] of Object.entries(branchRecords(live.code)))
    await put(key, Buffer.from(JSON.stringify(record)));
  for (const { key, bytes } of [large, small, audio]) await put(key, bytes);
  await put(legacyKey, legacy.bytes);
  return store;
}

/** One request; `host`: the Host header to send. */
export function request(port, pathname, { method = 'GET', headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const sent = host === undefined ? headers : { Host: host, ...headers };
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: sent }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
