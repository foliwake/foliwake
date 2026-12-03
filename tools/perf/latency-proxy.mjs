// A repeatable latency-injecting HTTP proxy for S3-compatible storage (TEST/MEASUREMENT ONLY).
// Every request waits rttMs/2 before it is forwarded and rttMs/2 before its answer is returned
// (one simulated round trip per request; bodies are forwarded unchanged, the Host header is kept
// so SigV4 signatures stay valid). With `mbps` each request body and answer body also waits its
// size at that rate (per request, not shared). Results obtained through it are SIMULATED latency, not hosted
// measurements.
//
// Each request is logged as { at, op, cls, key, status, up, down } where `op` is GET, HEAD, PUT,
// COPY (PUT with x-amz-copy-source), DELETE, POST or OTHER, `cls` a coarse key class
// (preview/blobs, preview/media, blobs, media, refs, records, code, probe, other) and `key` a
// SHA-256 prefix of the object path (no key, header or body is recorded).
//
// `throttleConcurrentWrites: true` (FAKE 429 STORE, speed work package W0/W1): a PUT to an object
// key while another PUT to the same key is in flight through this proxy is answered 429 SlowDown
// without being forwarded — what Cloudflare R2 answers to concurrent writes on one key. Results
// obtained with it are an EMULATION of throttling, not an R2 measurement.
import { createHash } from 'node:crypto';
import http from 'node:http';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function classOf(objectPath) {
  const k = objectPath.replace(/^\/[^/]+\/?/, ''); // strip the bucket
  if (k === '') return 'bucket';
  const preview = k.startsWith('preview/');
  const rest = preview ? k.slice(8) : k;
  const base = rest.startsWith('blobs/') ? 'blobs' : rest.startsWith('media/') ? 'media' : rest.startsWith('refs/') ? 'refs' : /^(content-releases|site-releases|code-releases|code-provenance|provenance)\//.test(rest) ? 'records' : rest.startsWith('code/') ? 'code' : rest.startsWith('_probe/') ? 'probe' : 'other';
  return preview ? `preview/${base}` : base;
}

export async function startLatencyProxy({ targetPort, targetHost = '127.0.0.1', rttMs: initialRttMs = 0, port = 0, host = '127.0.0.1', throttleConcurrentWrites = false, mbps: initialMbps = 0 }) {
  const log = [];
  let rttMs = initialRttMs; // setLink() changes both between measured steps (setup runs without latency)
  let mbps = initialMbps;
  const writing = new Map(); // object path → PUTs in flight
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      const op = req.method === 'PUT' && req.headers['x-amz-copy-source'] ? 'COPY' : ['GET', 'HEAD', 'PUT', 'DELETE', 'POST'].includes(req.method) ? req.method : 'OTHER';
      const entry = { at: Date.now(), op, cls: classOf(url.pathname), key: createHash('sha256').update(url.pathname).digest('hex').slice(0, 16), status: null, up: body.length, down: 0 };
      log.push(entry);
      const objectWrite = req.method === 'PUT' && entry.cls !== 'bucket';
      if (objectWrite && throttleConcurrentWrites && (writing.get(url.pathname) ?? 0) > 0) {
        if (rttMs > 0) await sleep(rttMs);
        entry.status = 429;
        entry.throttled = true;
        const body429 = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Error><Code>SlowDown</Code><Message>Reduce your request rate.</Message></Error>');
        entry.down = body429.length;
        res.writeHead(429, { 'content-type': 'application/xml', 'content-length': String(body429.length) });
        res.end(body429);
        return;
      }
      if (objectWrite) writing.set(url.pathname, (writing.get(url.pathname) ?? 0) + 1);
      const release = () => {
        if (objectWrite) writing.set(url.pathname, (writing.get(url.pathname) ?? 1) - 1);
      };
      if (rttMs > 0) await sleep(rttMs / 2);
      if (mbps > 0 && body.length > 0) await sleep((body.length * 8) / (mbps * 1000)); // SIMULATED per-request upload rate
      const upstream = http.request({ host: targetHost, port: targetPort, method: req.method, path: req.url, headers: req.headers }, (answer) => {
        const out = [];
        answer.on('data', (c) => out.push(c));
        answer.on('end', async () => {
          const bytes = Buffer.concat(out);
          entry.status = answer.statusCode;
          entry.down = bytes.length;
          release();
          if (rttMs > 0) await sleep(rttMs / 2);
          if (mbps > 0 && req.method !== 'HEAD' && bytes.length > 0) await sleep((bytes.length * 8) / (mbps * 1000)); // SIMULATED per-request download rate
          res.writeHead(answer.statusCode, answer.headers);
          res.end(bytes);
        });
      });
      upstream.on('error', () => {
        release();
        res.destroy();
      });
      upstream.end(body);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  return { port: address.port, origin: `http://${host}:${address.port}`, log, get rttMs() { return rttMs; }, setLink: (link) => { rttMs = link.rttMs ?? rttMs; mbps = link.mbps ?? mbps; }, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

/** Request counts of a log slice: by op, by class, bytes, and repeated (op, key) accesses. */
export function summarizeLog(entries) {
  const byOp = {};
  const byClass = {};
  const seen = new Map();
  let up = 0;
  let down = 0;
  for (const e of entries) {
    byOp[e.op] = (byOp[e.op] ?? 0) + 1;
    const c = (byClass[e.cls] ??= {});
    c[e.op] = (c[e.op] ?? 0) + 1;
    up += e.up;
    down += e.down;
    const id = `${e.op} ${e.key}`;
    seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  let repeated = 0;
  let repeatedKeys = 0;
  for (const n of seen.values()) if (n > 1) {
    repeated += n - 1;
    repeatedKeys += 1;
  }
  // The same key read by GET more than once, or written then read back (PUT then GET).
  const keyOps = new Map();
  for (const e of entries) {
    if (!keyOps.has(e.key)) keyOps.set(e.key, []);
    keyOps.get(e.key).push(e.op);
  }
  let putThenGet = 0;
  for (const ops of keyOps.values()) {
    const i = ops.indexOf('PUT');
    if (i >= 0 && ops.slice(i + 1).includes('GET')) putThenGet += 1;
  }
  const throttled = entries.filter((e) => e.status === 429).length;
  return { requests: entries.length, byOp, byClass, up, down, repeated, repeatedKeys, putThenGet, throttled };
}
