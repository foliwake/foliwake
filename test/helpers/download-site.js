// A site whose store holds files that are only downloaded (docs/contracts/media-catalog.md §8.1), each with content a
// browser would show or run if it were let to. As records and objects in a memory store: live and its preview with a
// history of two releases each, and one branch. What an answer with such a file must be, and what a refusal must be.
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { branchLabel, branchRefKey, selectionKey } from '@foliwake/release-formats/branches';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { MOVING_SQUARE } from './video.js';

const HTML = '<!doctype html><script>document.title = "opened"</script>';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>';
const MHTML = `MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="b"\r\n\r\n--b\r\n\r\n${HTML}\r\n--b--`;

/** What an author may have uploaded, by the extension the file had. */
export const AUTHORED = {
  html: Buffer.from(HTML),
  svg: Buffer.from(SVG),
  js: Buffer.from('self.addEventListener("fetch", () => {});\n'),
  mhtml: Buffer.from(MHTML),
  pdf: Buffer.from('%PDF-1.7\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >> >> endobj\n%%EOF'),
};

export function downloadOf(bytes) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { bytes, hash, etag: `"${hash}"`, key: `media/${hash}.fwdl`, path: `/media/${hash}.fwdl` };
}

/** The authored files, which live lists now, by their extension. */
export const PUBLISHED = Object.fromEntries(Object.entries(AUTHORED).map(([ext, bytes]) => [ext, downloadOf(bytes)]));

const videoHash = createHash('sha256').update(MOVING_SQUARE).digest('hex');

/** A video, which live and its preview list beside the downloads (test/files/video-responders.test.js). */
export const LISTED_VIDEO = {
  bytes: MOVING_SQUARE,
  etag: `"${videoHash}"`,
  key: `media/${videoHash}.mp4`,
  path: `/media/${videoHash}.mp4`,
};

const LISTED_DRAWING = Buffer.from(`${SVG}<!-- a picture -->`);
const svgHash = createHash('sha256').update(LISTED_DRAWING).digest('hex');

/** An SVG that is listed as a picture, with a script that no check would let in: what an answer says has to do. */
export const LISTED_SVG = {
  bytes: LISTED_DRAWING,
  etag: `"${svgHash}"`,
  key: `media/${svgHash}.svg`,
  path: `/media/${svgHash}.svg`,
};

/** What live and its preview list. */
export const LISTED = [...Object.values(PUBLISHED), LISTED_VIDEO, LISTED_SVG];

const marked = (where) => downloadOf(Buffer.from(`${HTML}<!-- ${where} -->`));

/** Files by who lists them: an earlier live release, the current preview, an earlier preview, nobody. */
export const ELSEWHERE = {
  liveBefore: marked('an earlier live release'),
  preview: marked('the current preview'),
  previewBefore: marked('an earlier preview'),
  uploaded: marked('an upload nobody published'),
};

export const EMPTY_CODE = { schema: 'code-release/1', files: {} };
export const CODE_RELEASE = codeReleaseId(EMPTY_CODE);
const BRANCH = branchLabel('feature');
export const PREVIEW_HOST = 'preview.files.localhost';
export const BRANCH_HOST = `${BRANCH}.${PREVIEW_HOST}`;
const SELECTION = `sel_${'4'.repeat(32)}`;

/** The records of a committed chain, newest release last; `releases`: the keys that each release lists. */
export function chainRecords(prefix, ref, releases) {
  const records = {};
  const idOf = (kind, n) => `${kind}_${String(n).padStart(32, '0')}`;
  for (const [n, keys] of releases.entries()) {
    const content = idOf('cr', n);
    const parent = n === 0 ? null : idOf('sr', n - 1);
    records[`${prefix}site-releases/${idOf('sr', n)}.json`] = {
      content_release: content,
      code_release: CODE_RELEASE,
      parent,
    };
    records[`${prefix}content-releases/${content}.json`] = { entries: { '/': { media: keys } } };
  }
  records[ref] = { site_release: idOf('sr', releases.length - 1), generation: releases.length };
  return records;
}

export async function putRecords(store, records) {
  for (const [key, record] of Object.entries(records)) {
    await store.putCreateOnly(key, Buffer.from(JSON.stringify(record)));
  }
}

const branchRecords = {
  [branchRefKey(BRANCH)]: { branch: 'feature', generation: 1, selection: SELECTION },
  [selectionKey(BRANCH, SELECTION)]: { branch: 'feature', code_release: CODE_RELEASE, parent: null },
};

/** The store of the site. */
export async function downloadStore() {
  const store = createMemoryStore();
  const published = LISTED.map(({ key }) => key);
  const { liveBefore, preview, previewBefore } = ELSEWHERE;
  await putRecords(store, {
    ...chainRecords('', 'refs/live.json', [[liveBefore.key], published]),
    ...chainRecords('preview/', 'refs/preview.json', [[previewBefore.key], [...published, preview.key]]),
    [`code-releases/${CODE_RELEASE}.json`]: EMPTY_CODE,
    ...branchRecords,
  });
  for (const { key, bytes } of [...LISTED, ...Object.values(ELSEWHERE)]) {
    await store.putCreateOnly(key, bytes, 'application/octet-stream');
  }
  return store;
}

/** `store` with every read of a download or a video recorded, as `<operation> <key>`. */
export function watchedDownloads(store) {
  const reads = [];
  const noted = (operation, read) =>
    read &&
    ((key, ...rest) => {
      if (/\.(?:fwdl|mp4)$/i.test(key)) reads.push(`${operation} ${key}`);
      return read.call(store, key, ...rest);
    });
  const { get, head, getStream, readBounded } = store;
  const watched = { get: noted('get', get), head: noted('head', head), getStream: noted('getStream', getStream) };
  if (readBounded) watched.readBounded = noted('readBounded', readBounded);
  return { reads, store: { ...store, ...watched } };
}

/** The headers of §8.1, as an HTTP client sees them. */
const POLICY = {
  'content-type': 'application/octet-stream',
  'content-disposition': 'attachment',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "sandbox; default-src 'none'",
  'cross-origin-resource-policy': 'same-origin',
};

/** Whether an answer has the headers of the policy, each once and exactly. */
export function assertPolicy(answer, what) {
  for (const [name, value] of Object.entries(POLICY)) assert.equal(answer.headers[name], value, `${what}: ${name}`);
}

/** A refusal: never a success, and no byte of the file; what else it says is the responder's own. */
export function assertNotSent(answer, bytes, what) {
  assert.ok(answer.status >= 400, `${what}: ${answer.status}`);
  assert.ok(!answer.body.includes(bytes), `${what}: no byte of the file`);
}
