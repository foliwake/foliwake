// An in-memory S3-compatible endpoint as an injectable `fetch` for createS3Store (TEST ONLY).
// Implements GET / HEAD (bucket and object) / PUT with If-None-Match: * and If-Match, DELETE, with ETags.
// Fault modes (speed work package W0/W1):
//   throttle: 'concurrent-writes'  — a conditional PUT to a key while another PUT to that key is in
//              flight is answered 429 (what Cloudflare R2 answers to concurrent writes on one key);
//   throttle: n (number)            — the next n requests are answered 429;
//   ignoreConditions: true          — If-None-Match / If-Match are ignored (a broken store: C4 fails);
//   latencyMs                       — every request waits this long (simulated, not measured);
//   failAll: status                 — every request is answered with this status (e.g. 403);
//   override(method, key) → { status, code? } | 'reset' | null — answer one request with that status and
//                                     S3 error code (or reset the connection) instead of handling it;
//   noEtag: true                    — successful answers carry no ETag header;
//   md5Etags: true                  — ETags are the MD5 of the bytes (as S3, R2 and SeaweedFS give single-part
//                                     uploads) and a GET with If-None-Match is answered 304 when it names the
//                                     ETag; `etagOn304` overrides the ETag header such a 304 states (null: none);
//   weak304: true                   — every GET with If-None-Match is answered 304 with the weak tag W/<asked tag>,
//                                     whatever the object holds (a weak validator promises no identical bytes).
//   ranges: true                    — a GET with `Range` is answered with that part (fake-s3-ranges.js); without it
//                                     the whole object is sent.
// `requests` counts every request; `log` holds { method, key, status } (keys only for tests).
import { createHash } from 'node:crypto';

import { rangeAnswer } from './fake-s3-ranges.js';

export function fakeS3({ bucket = 'fake-bucket', latencyMs = 0, throttle = null, ignoreConditions = false, md5Etags = false, ranges = false } = {}) {
  const objects = new Map(); // key → { body, etag }
  const inflight = new Map(); // key → writes in flight
  let etagSeq = 0;
  const state = { requests: 0, log: [], throttle, ignoreConditions, failAll: null, latencyMs, bucketExists: true, override: null, noEtag: false, md5Etags, etagOn304: undefined, weak304: false, bytesDown: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const reply = (status, body = '', headers = {}) => new Response(status === 204 || status === 304 ? null : body, { status, headers });
  const xmlError = (code) => `<?xml version="1.0"?><Error><Code>${code}</Code></Error>`;

  async function fetchImpl(request) {
    state.requests += 1;
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const [b, ...rest] = parts;
    const key = rest.join('/');
    const method = request.method;
    const body = method === 'PUT' ? Buffer.from(await request.arrayBuffer()) : null;
    const entry = { method, key, status: 0 };
    state.log.push(entry);
    const done = (res) => {
      entry.status = res.status;
      return res;
    };
    if (state.failAll) return done(reply(state.failAll, xmlError('AccessDenied')));
    const forced = state.override?.(method, key) ?? null;
    if (forced === 'reset') throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    if (forced) return done(reply(forced.status, forced.code ? xmlError(forced.code) : ''));
    if (typeof state.throttle === 'number' && state.throttle > 0) {
      state.throttle -= 1;
      return done(reply(429, xmlError('SlowDown')));
    }
    const writing = method === 'PUT' && key !== '';
    if (writing && state.throttle === 'concurrent-writes' && (inflight.get(key) ?? 0) > 0) return done(reply(429, xmlError('SlowDown')));
    if (writing) inflight.set(key, (inflight.get(key) ?? 0) + 1);
    try {
      if (state.latencyMs) {
        // Honour the request's abort signal (the adapter's timeout), as a real fetch does.
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, state.latencyMs);
          request.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(request.signal.reason);
          }, { once: true });
        });
      }
      if (b !== bucket || !state.bucketExists) return done(reply(404, xmlError('NoSuchBucket')));
      if (key === '') return done(reply(method === 'HEAD' || method === 'PUT' ? 200 : 400));
      const current = objects.get(key);
      if (method === 'GET' && current && state.weak304 && request.headers.get('if-none-match')) return done(reply(304, '', { etag: `W/${request.headers.get('if-none-match')}` }));
      if (method === 'GET' && current && state.md5Etags && request.headers.get('if-none-match') === current.etag) {
        const stated = state.etagOn304 === undefined ? current.etag : state.etagOn304;
        return done(reply(304, '', stated === null ? {} : { etag: stated }));
      }
      if (method === 'HEAD') {
        if (!current) return done(reply(404));
        const facts = { 'content-length': String(current.body.length), 'content-type': 'application/octet-stream' };
        return done(reply(200, null, { ...(state.noEtag ? {} : { etag: current.etag }), ...facts }));
      }
      if (method === 'GET' && current) state.bytesDown += current.body.length;
      // Content-Length on a whole object, as S3, R2 and SeaweedFS send it (a streamed read needs no HEAD for its size).
      const sized = () => ({
        'content-type': 'application/octet-stream',
        'content-length': String(current.body.length),
      });
      const tagged = () => (state.noEtag ? {} : { etag: current.etag });
      if (method === 'GET' && !current) return done(reply(404, xmlError('NoSuchKey')));
      const part = method === 'GET' && ranges ? rangeAnswer(request.headers.get('range') ?? '', current) : null;
      if (part) return done(part);
      if (method === 'GET') return done(reply(200, current.body, { ...tagged(), ...sized() }));
      if (method === 'DELETE') {
        objects.delete(key);
        return done(reply(204));
      }
      if (method === 'PUT') {
        const ifNone = request.headers.get('if-none-match');
        const ifMatch = request.headers.get('if-match');
        if (!state.ignoreConditions) {
          if (ifNone === '*' && current) return done(reply(412, xmlError('PreconditionFailed')));
          if (ifMatch !== null) {
            if (!current) return done(reply(404, xmlError('NoSuchKey')));
            if (current.etag !== ifMatch) return done(reply(412, xmlError('PreconditionFailed')));
          }
        }
        etagSeq += 1;
        const etag = state.md5Etags ? `"${createHash('md5').update(body).digest('hex')}"` : `"${createHash('md5').update(body).update(String(etagSeq)).digest('hex')}"`;
        objects.set(key, { body, etag });
        return done(reply(200, '', state.noEtag ? {} : { etag }));
      }
      return done(reply(405));
    } finally {
      if (writing) inflight.set(key, (inflight.get(key) ?? 1) - 1);
    }
  }
  return { fetch: fetchImpl, state, objects, options: { endpoint: 'http://fake-s3.test', bucket, accessKeyId: 'fake-key-id', secretAccessKey: 'fake-secret-value', fetch: fetchImpl } };
}
