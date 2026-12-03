// Repeatable latency / throttling proxy for an S3-compatible store (W7 storage benchmark).
// MEASUREMENT ONLY. Everything that passes through it is SIMULATED network behaviour on top
// of the real local store; results obtained through it must be labelled "simulated".
//
// Per request (all configurable, all deterministic apart from the seeded jitter):
//   - rttMs: one simulated round trip, split rttMs/2 before forwarding and rttMs/2 before
//     answering; `jitterMs` adds a seeded uniform ±jitter to each half.
//   - handshakeRtts: the first request on every NEW client socket waits handshakeRtts × rttMs
//     more (models TCP + TLS set-up that a real remote connection costs; local TCP is free).
//   - bandwidthBps: request and response bodies additionally wait bytes × 8 / bps.
//   - closeConnections: every response carries `Connection: close`, so the client cannot
//     reuse sockets (the "no reuse" counterfactual).
//   - throttleSameKeyWrites: a PUT to a key while another PUT to the same key is still in
//     flight is answered 429 SlowDown without being forwarded (a MODEL of the behaviour the
//     S3 adapter's retry comment attributes to R2; its real frequency on R2 is unmeasured).
//
// The Host header is forwarded unchanged so SigV4 signatures stay valid. Nothing about a
// request is recorded except counters: no key, URL, header or body leaves this module.
import http from 'node:http';

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** Small seeded PRNG (mulberry32) so jitter is repeatable across runs. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function startStoreProxy({
  targetPort,
  targetHost = '127.0.0.1',
  rttMs = 0,
  jitterMs = 0,
  handshakeRtts = 0,
  bandwidthBps = 0,
  closeConnections = false,
  throttleSameKeyWrites = false,
  seed = 1,
  host = '127.0.0.1',
  port = 0,
} = {}) {
  const random = seededRandom(seed);
  const half = () => Math.max(0, rttMs / 2 + (jitterMs ? (random() * 2 - 1) * jitterMs : 0));
  const transfer = (bytes) => (bandwidthBps > 0 ? (bytes * 8 * 1000) / bandwidthBps : 0);
  const counters = { connections: 0, requests: 0, throttled: 0, forwarded: 0, up: 0, down: 0, byMethod: {}, byStatus: {} };
  const inFlightWrites = new Map(); // path → number of PUTs in flight
  const freshSockets = new WeakSet();
  const upstreamAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      counters.requests += 1;
      counters.byMethod[req.method] = (counters.byMethod[req.method] ?? 0) + 1;
      counters.up += body.length;
      let wait = half() + transfer(body.length);
      if (freshSockets.has(req.socket)) {
        freshSockets.delete(req.socket);
        wait += handshakeRtts * rttMs;
      }
      const path = new URL(req.url, 'http://x').pathname;
      const isWrite = req.method === 'PUT';
      const throttle = throttleSameKeyWrites && isWrite && (inFlightWrites.get(path) ?? 0) > 0;
      if (isWrite) inFlightWrites.set(path, (inFlightWrites.get(path) ?? 0) + 1);
      const finish = async (status, headers, bytes) => {
        if (isWrite) {
          const left = (inFlightWrites.get(path) ?? 1) - 1;
          if (left > 0) inFlightWrites.set(path, left);
          else inFlightWrites.delete(path);
        }
        counters.byStatus[status] = (counters.byStatus[status] ?? 0) + 1;
        counters.down += bytes.length;
        await sleep(half() + transfer(bytes.length));
        const out = { ...headers };
        if (closeConnections) out.connection = 'close';
        res.writeHead(status, out);
        res.end(bytes);
      };
      await sleep(wait);
      if (throttle) {
        counters.throttled += 1;
        await finish(429, { 'content-type': 'application/xml' }, Buffer.from('<?xml version="1.0"?><Error><Code>SlowDown</Code></Error>'));
        return;
      }
      counters.forwarded += 1;
      const upstream = http.request({ host: targetHost, port: targetPort, method: req.method, path: req.url, headers: req.headers, agent: upstreamAgent }, (answer) => {
        const out = [];
        answer.on('data', (c) => out.push(c));
        answer.on('end', () => {
          const headers = { ...answer.headers };
          delete headers.connection;
          delete headers['keep-alive'];
          void finish(answer.statusCode, headers, Buffer.concat(out));
        });
      });
      upstream.on('error', () => {
        if (isWrite) inFlightWrites.set(path, Math.max(0, (inFlightWrites.get(path) ?? 1) - 1));
        res.destroy();
      });
      upstream.end(body);
    });
  });
  server.on('connection', (socket) => {
    counters.connections += 1;
    freshSockets.add(socket);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  return {
    origin: `http://${host}:${address.port}`,
    port: address.port,
    counters,
    settings: { rttMs, jitterMs, handshakeRtts, bandwidthBps, closeConnections, throttleSameKeyWrites, seed },
    snapshot: () => JSON.parse(JSON.stringify(counters)),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        upstreamAgent.destroy();
        server.close(() => resolve());
      }),
  };
}
