// `foliwake server` behind a gateway with a domain of its own: website history opens on
// `r-<release>--<site>.history.<domain>:<gateway port>` through the gateway (a plain Node proxy that
// keeps the Host header, like Caddy's reverse_proxy). The dashboard and the CLI use
// http://localhost:<gateway port>; the site hosts are under example.test, reached by Host header only.
// The local case without a gateway (history.localhost) is in one-port-server.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertHistory,
  cliLogin,
  createSiteWithCli,
  publishFromProject,
  signInWithLink,
  waitReady,
} from './one-port-flow.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const DOMAIN = 'example.test';

const listening = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** The gateway: every request to the server's port as it came (Host kept), with X-Forwarded-For. */
function gatewayTo(port) {
  return http.createServer((req, res) => {
    const headers = { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress };
    const options = { host: '127.0.0.1', port, method: req.method, path: req.url, headers };
    const upstream = http.request(options, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
}

/** A port free on 127.0.0.1 now. */
async function freePort() {
  const probe = http.createServer();
  const port = await listening(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

describe('foliwake server behind a gateway with a domain: website history', () => {
  let dir;
  let child;
  let gateway;
  let output = '';
  let client = null;
  const target = { ownerEmail: 'owner@example.com', homeText: /<h1>Your Foliwake site is running<\/h1>/ };

  function serverEnv(port) {
    const env = { ...process.env, NODE_NO_WARNINGS: '1' };
    for (const name of Object.keys(env)) if (name.startsWith('FOLIWAKE_')) delete env[name];
    delete env.MYTEST__PREVIEW_TOKEN;
    return {
      ...env,
      FOLIWAKE_NO_UPDATE_CHECK: '1',
      FOLIWAKE_DATA_DIR: path.join(dir, 'data'),
      FOLIWAKE_PORT: String(port),
      FOLIWAKE_OWNER_EMAIL: target.ownerEmail,
      FOLIWAKE_PUBLIC_ORIGIN: target.origin,
      FOLIWAKE_DOMAIN: DOMAIN,
      FOLIWAKE_TRUST_PROXY: '1',
    };
  }

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-history-gateway-'));
    const serverPort = await freePort();
    gateway = gatewayTo(serverPort);
    target.port = await listening(gateway);
    target.origin = `http://localhost:${target.port}`;
    target.historyDomain = `history.${DOMAIN}`;
    target.logs = async () => output;
    child = spawn(process.execPath, [CLI, 'server'], { env: serverEnv(serverPort) });
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
  });
  after(async () => {
    client?.close();
    if (child) {
      const exited = new Promise((resolve) => child.on('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    gateway?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the start names the history hosts of the domain, with the gateway port', async () => {
    const startLog = await waitReady(target);
    const hosts = `http://r-<release>--<site>\\.history\\.example\\.test:${target.port}/`;
    assert.match(startLog, new RegExp(`Website history: ${hosts}`));
    target.startLog = startLog;
  });

  test('a past version opens through the gateway on history.example.test', async () => {
    const session = await signInWithLink(target, target.startLog);
    client = await cliLogin(target, session);
    await createSiteWithCli(client);
    await publishFromProject(client);
    await assertHistory(target, session);
  });
});
