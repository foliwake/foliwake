// An S3 endpoint in memory, for createS3Store's `fetch`: objects are generated as they are read, so a
// test can serve a file far larger than it could hold, and can tell how much of it was ever asked for.
import { codeReleaseId } from '@foliwake/versioned-repository/foliwake-records';
import { createHash } from 'node:crypto';

const CHUNK_BYTES = 64 * 1024;
const CHUNK = new Uint8Array(CHUNK_BYTES).fill(120);

/** The hash of the bytes a generated object of `size` holds, which is the name it would have. */
export function generatedHash(size) {
  const hash = createHash('sha256');
  for (let left = size; left > 0; left -= CHUNK_BYTES) hash.update(CHUNK.subarray(0, Math.min(CHUNK_BYTES, left)));
  return hash.digest('hex');
}

function generatedBody(size, counters) {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= size) return controller.close();
      const length = Math.min(CHUNK_BYTES, size - sent);
      controller.enqueue(CHUNK.subarray(0, length));
      sent += length;
      counters.bytesGenerated += length;
    },
    cancel() {
      counters.cancelled += 1;
    },
  }, { highWaterMark: 0 });
}

// A chunk at a time, so that a test's memory measures the reader, not this.
function bodyOfBytes(bytes) {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(new Uint8Array(bytes.subarray(at, at + CHUNK_BYTES)));
      at += CHUNK_BYTES;
    },
  }, { highWaterMark: 0 });
}

function parsedRange(header, size) {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header);
  const start = first === '' ? Math.max(size - Number(last), 0) : Number(first);
  const end = first !== '' && last !== '' ? Math.min(Number(last), size - 1) : size - 1;
  return start > end ? null : { start, end };
}

function missing() {
  const body = '<Error><Code>NoSuchKey</Code></Error>';
  return new Response(body, { status: 404, headers: { 'content-type': 'application/xml' } });
}

/** `objects`: key -> { size } generated, or { bytes } as given; with both, `size` is only what it claims. */
export function fakeS3({ objects, bucket = 'test' }) {
  const counters = { bytesGenerated: 0, cancelled: 0, gets: [], heads: [] };

  function objectBody(object, start, end) {
    if (object.bytes) return bodyOfBytes(object.bytes.subarray(start, end + 1 === object.size ? object.bytes.length : end + 1));
    return generatedBody(end - start + 1, counters);
  }

  async function fetchImpl(request) {
    const url = new URL(request.url);
    const key = decodeURIComponent(url.pathname.slice(`/${bucket}/`.length));
    const object = objects[key];
    if (request.method === 'HEAD') counters.heads.push(key);
    if (request.method === 'GET') counters.gets.push(key);
    if (!object) return missing();
    const size = object.size ?? object.bytes.length;
    const headers = { etag: '"token"', 'content-type': 'application/octet-stream', 'content-length': String(size) };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });

    const rangeHeader = request.headers.get('range');
    if (!rangeHeader) return new Response(objectBody(object, 0, size - 1), { status: 200, headers });
    const range = parsedRange(rangeHeader, size);
    if (!range) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    return new Response(objectBody(object, range.start, range.end), {
      status: 206,
      headers: {
        ...headers,
        'content-length': String(range.end - range.start + 1),
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
      },
    });
  }

  return { fetchImpl, counters };
}

/** A minimal committed release whose content lists `mediaKeys`, and a code release listing `codeFiles`. */
export function releaseObjects({ mediaKeys = [], codeFiles = {} }) {
  const site = `sr_${'1'.repeat(32)}`;
  const content = `cr_${'2'.repeat(32)}`;
  const record = { schema: 'code-release/1', files: codeFiles };
  const code = codeReleaseId(record);
  const records = {
    'refs/live.json': { site_release: site, generation: 1 },
    [`site-releases/${site}.json`]: { content_release: content, code_release: code, parent: null },
    [`content-releases/${content}.json`]: { entries: { '/': { media: mediaKeys } } },
    [`code-releases/${code}.json`]: record,
  };
  const objects = {};
  for (const [key, record] of Object.entries(records)) objects[key] = { bytes: Buffer.from(JSON.stringify(record)) };
  return { objects, code };
}
