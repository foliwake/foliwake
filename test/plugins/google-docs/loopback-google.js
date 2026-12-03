// TEST-ONLY: the fake Google of helpers.js (makeGoogle) behind a real HTTPS
// server on 127.0.0.1, so a sync runs through the ENGINE's approved fetch and
// shared host rate ledger with the real Google host names (and therefore the
// real host families google-api / google-content).
//
// How the fixed https://*.googleapis.com and https://*.googleusercontent.com
// URLs of the plugin reach the loopback server, without any change to the
// plugin or the engine:
// - name resolution: the engine's own test seam (SyncOptions.network.resolve)
//   answers 127.0.0.1 for exactly these names, and the source's network policy
//   allows 127.0.0.1 (SyncOptions.network.allowHosts);
// - port and trust: `routeGoogleToLoopback` wraps node:https `request` in THIS
//   process (or, through `--import` of this module with
//   FOLIWAKE_TEST_GOOGLE_LOOPBACK set, in a child process) and, for those host
//   names only, replaces port 443 by the server's port and adds the test CA.
//   URL, Host name and TLS server name stay Google's.
// The certificate is generated with openssl per run (as the acquisition tests do).
import '../../isolate-ledger.js';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Google host names the loopback server answers for. */
export const GOOGLE_SANS = ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com', '*.googleusercontent.com'];

/** Whether `host` is one of the routed Google names (DNS-label boundaries). */
export function isRoutedGoogleHost(host) {
  const h = String(host).toLowerCase().replace(/\.$/, '');
  return ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com'].includes(h) || h.endsWith('.googleusercontent.com');
}

let tlsPromise = null;
/** A self-signed certificate (its own CA) for the routed Google names. */
export function googleTls() {
  tlsPromise ??= (async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-gdocs-tls-'));
    try {
      await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=foliwake-gdocs-test', '-addext', `subjectAltName=${GOOGLE_SANS.map((h) => `DNS:${h}`).join(',')}`, '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')]);
      return { cert: await readFile(path.join(dir, 'cert.pem'), 'utf8'), key: await readFile(path.join(dir, 'key.pem'), 'utf8') };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  return tlsPromise;
}

/**
 * Starts the loopback HTTPS server. `answer(url, init)` is a fake op.fetch
 * (helpers.js makeGoogle().fetch, possibly wrapped); every request is
 * recorded in `hits` as { host, path, method } (never bodies or headers).
 */
export async function startLoopbackGoogle(answer) {
  const tls = await googleTls();
  const hits = [];
  const sockets = new Set();
  const server = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ host, path: req.url, method: req.method });
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) if (name !== 'host' && name !== 'connection' && name !== 'content-length' && typeof value === 'string') headers[name] = value;
      const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
      Promise.resolve()
        .then(() => answer(`https://${host}${req.url}`, { method: req.method, headers, ...(body !== undefined ? { body } : {}) }))
        .then(async (response) => {
          const bytes = Buffer.from(await response.arrayBuffer());
          const out = {};
          response.headers.forEach((value, name) => {
            if (name !== 'content-length' && name !== 'transfer-encoding') out[name] = value;
          });
          res.writeHead(response.status, { ...out, 'content-length': String(bytes.byteLength) }).end(bytes);
        })
        .catch((error) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end(`fake google: ${error?.message ?? error}`);
          else res.destroy();
        });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    ca: tls.cert,
    hits,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * Routes node:https requests for the Google names to the loopback port with
 * the test CA (this process only). Returns the restore function.
 */
export function routeGoogleToLoopback({ port, ca }) {
  const original = https.request;
  https.request = function routed(...args) {
    const options = args.find((a) => a !== null && typeof a === 'object' && !(a instanceof URL));
    if (options && isRoutedGoogleHost(options.hostname ?? options.host ?? '')) {
      options.port = port;
      options.ca = ca;
    }
    return original.apply(this, args);
  };
  return () => {
    https.request = original;
  };
}

/** SyncOptions.network for a sync against the loopback Google (the engine's resolve seam). */
export const loopbackNetwork = {
  allowHosts: ['127.0.0.1'],
  resolve: async (host) => {
    if (!isRoutedGoogleHost(host)) throw new Error('not a routed test host');
    return [{ address: '127.0.0.1', family: 4 }];
  },
};

// `node --import <this module>` in a child process: route when asked.
if (process.env.FOLIWAKE_TEST_GOOGLE_LOOPBACK) {
  const { port, caFile } = JSON.parse(process.env.FOLIWAKE_TEST_GOOGLE_LOOPBACK);
  routeGoogleToLoopback({ port, ca: await readFile(caFile, 'utf8') });
}
