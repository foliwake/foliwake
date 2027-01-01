// One byte range of an object, as S3, R2 and SeaweedFS answer a GET with `Range` (TEST ONLY): fake-s3.js with
// `ranges: true`. Without that option the fake store sends the whole object, which a store may.
const ONE_RANGE = /^bytes=(\d*)-(\d*)$/;

/** The first and last byte asked for, or null for a form S3 ignores; the last may lie beyond the end. */
function boundsOf(range, size) {
  const [, first, last] = ONE_RANGE.exec(range) ?? [];
  if (first === undefined || (first === '' && last === '')) return null;
  if (first === '') return { start: Math.max(0, size - Number(last)), end: size - 1 };
  return { start: Number(first), end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

/** The 206 or 416 for `range` of `object` ({ body, etag }); null when the whole object is the answer. */
export function rangeAnswer(range, object) {
  const size = object.body.length;
  const bounds = boundsOf(range, size);
  if (bounds === null) return null;
  const { start, end } = bounds;
  if (start >= size || start > end) {
    return new Response('', { status: 416, headers: { 'content-range': `bytes */${size}` } });
  }
  const headers = {
    'content-type': 'application/octet-stream',
    'content-length': String(end - start + 1),
    'content-range': `bytes ${start}-${end}/${size}`,
    etag: object.etag,
  };
  return new Response(object.body.subarray(start, end + 1), { status: 206, headers });
}
