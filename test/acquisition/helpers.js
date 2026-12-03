// Helpers of the acquisition tests (Git acquisition step 2). Test-only: they
// may start openssl and git; production code never does.
import '../isolate-ledger.js';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export const run = promisify(execFile);

/** Host names the emulator answers for (fixed provider hosts plus a self-managed GitLab). */
export const EMULATED_HOSTS = ['github.com', 'api.github.com', 'codeload.github.com', 'raw.githubusercontent.com', 'gitlab.com', 'gitlab.example.test', 'evil.example.test'];

export async function tempDir(label) {
  return mkdtemp(path.join(os.tmpdir(), `foliwake-acq-${label}-`));
}

export async function removeDir(dir) {
  if (dir) await rm(dir, { recursive: true, force: true });
}

let tlsPromise = null;
/** One self-signed certificate for every emulated name (it is its own CA). */
export function testTls() {
  tlsPromise ??= (async () => {
    const dir = await tempDir('tls');
    try {
      await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=foliwake-acquisition-test', '-addext', `subjectAltName=${EMULATED_HOSTS.map((h) => `DNS:${h}`).join(',')}`, '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')]);
      return { cert: await readFile(path.join(dir, 'cert.pem'), 'utf8'), key: await readFile(path.join(dir, 'key.pem'), 'utf8') };
    } finally {
      await removeDir(dir);
    }
  })();
  return tlsPromise;
}

/** An HTTPS server on 127.0.0.1 answering for every emulated name; `handler(req, res, host)`. */
export async function startHttps(handler) {
  const tls = await testTls();
  const sockets = new Set();
  const server = https.createServer({ cert: tls.cert, key: tls.key }, (req, res) => {
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    Promise.resolve()
      .then(() => handler(req, res, host))
      .catch((error) => {
        if (!res.headersSent) res.writeHead(500).end(String(error?.message ?? error));
        else res.destroy();
      });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    sockets,
    seam: { connect: Object.fromEntries(EMULATED_HOSTS.map((h) => [h, { address: '127.0.0.1', port }])), ca: tls.cert },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Reads a request body. */
export function body(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/** A deterministic clock: now() returns `t`, advance(ms) moves it. */
export function clock(start = Date.UTC(2026, 9, 20, 12, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    /** A sleep that advances the clock instead of waiting (still honours cancellation). */
    sleep: async (ms, signal) => {
      if (signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'SOURCE_CANCELLED' });
      t += ms;
    },
  };
}
