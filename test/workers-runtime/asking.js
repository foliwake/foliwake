// One HTTP request to a delivery on this computer, and what of its answer both deliveries must agree on.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';

// What the HTTP layer of each runtime adds by itself.
const TRANSPORT_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
// Where an answer came from, not what it says: the Worker keeps answers in the cache of its runtime, Node here in none.
const CACHE_MARK = 'x-cache';

/** `http.request` follows no redirect and adds no header of its own. */
export function ask(port, route, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function comparedHeaders(headers) {
  const isCompared = ([name]) => !TRANSPORT_HEADERS.has(name) && name !== CACHE_MARK;
  const kept = Object.entries(headers).filter(isCompared);
  return Object.fromEntries(kept.sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The Workers runtime sends a body that its Node layer got whole (a page, a sitemap) in chunks, without
 * Content-Length. Only then is the length of the other answer left out; the bytes are compared all the same.
 */
function expectedHeaders(actual, expected) {
  const headers = comparedHeaders(expected.headers);
  const isChunked = actual.headers['transfer-encoding'] === 'chunked' && !('content-length' in actual.headers);
  if (isChunked) delete headers['content-length'];
  return headers;
}

/** Status, headers and the bytes of the body are the same; `what` names the request in a failure. */
export function assertSameAnswer(actual, expected, what) {
  assert.equal(actual.status, expected.status, `${what}: status`);
  assert.deepEqual(comparedHeaders(actual.headers), expectedHeaders(actual, expected), `${what}: headers`);
  const lengths = `${actual.body.length} and ${expected.body.length} bytes`;
  assert.ok(actual.body.equals(expected.body), `${what}: the bodies differ (${lengths})`);
}
