// The CLI API of a Docker install, against a real Docker engine, opt-in like
// docker-integration.test.js: FOLIWAKE_DOCKER_IT_IMAGE=<a Foliwake server image on this engine>.
// The dashboard and the API share the instance's one address; the container itself splits them
// (src/server/one-port/routes.ts), so it works the same with and without a gateway in front.
//
//   1. A local install (http://localhost:<port>, plain HTTP, no gateway): owner link → `foliwake
//      login` (device code) → `whoami` → `create --create-site` → `site status --server`; a Bearer
//      /api/rpc reaches the API, the session cookie the dashboard; the project is published and a
//      past version opens on r-<release>--<site>.history.localhost:<port> (website history).
//   2. The same through a gateway: FOLIWAKE_DOCKER_IT_GATEWAY_IMAGE=<a Caddy 2 image> runs
//      `caddy reverse-proxy` on the instance's network in front of it; the public address moves to
//      the gateway's port (`foliwake docker configure --public-origin`) and the flow runs again there,
//      history included (its links follow the gateway's port).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertHistory,
  assertRemoteSiteStatus,
  assertRpcSplit,
  cliLogin,
  createSiteWithCli,
  publishFromProject,
  signInWithLink,
  tokenOf,
} from '../server/one-port-flow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const IMAGE = process.env.FOLIWAKE_DOCKER_IT_IMAGE;
const GATEWAY_IMAGE = process.env.FOLIWAKE_DOCKER_IT_GATEWAY_IMAGE;
const OWNER = 'it@example.com';
const HOME_TEXT = /<h1>Your Foliwake site is running<\/h1>/;

const dockerReady = () => spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const skip = !IMAGE
  ? 'set FOLIWAKE_DOCKER_IT_IMAGE to a Foliwake server image to run it'
  : !dockerReady()
    ? 'Docker is not available'
    : false;
const gatewaySkip = skip || (!GATEWAY_IMAGE && 'set FOLIWAKE_DOCKER_IT_GATEWAY_IMAGE to a Caddy 2 image');

const NAME = `fwapi-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`;
const GATEWAY = `${NAME}-gateway`;
const config = mkdtempSync(path.join(os.tmpdir(), 'foliwake-docker-api-'));

/** `foliwake docker …` with its own settings folder: { code, out, err }. */
function foliwakeDocker(...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: config };
  for (const key of Object.keys(env)) {
    if (key.startsWith('FOLIWAKE_STORAGE_') || key.startsWith('OTEL_')) delete env[key];
  }
  const result = spawnSync(process.execPath, [CLI, 'docker', ...args], { env, encoding: 'utf8', timeout: 300_000 });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

/** A port the system has free on 127.0.0.1 now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** The whole CLI flow on one public address; `startLog` holds a fresh owner sign-in link. */
async function cliFlowOn(target, startLog, { createSite }) {
  const session = await signInWithLink(target, startLog);
  const client = await cliLogin(target, session);
  try {
    assert.match(client.whoami, new RegExp(`Server\\s+${target.origin.replace(/[.]/g, '\\.')}`));
    if (createSite) await createSiteWithCli(client);
    if (createSite) await publishFromProject(client);
    await assertRemoteSiteStatus(client, target);
    await assertRpcSplit(target, session, tokenOf(client, target.origin));
    await assertHistory(target, session);
  } finally {
    client.close();
  }
}

/** Caddy on the instance's network, published on 127.0.0.1:<port>, proxying everything to it. */
function startGateway(port) {
  const proxy = ['caddy', 'reverse-proxy', '--from', 'http://:8000', '--to', 'http://foliwake:8080'];
  execFileSync('docker', [
    'run', '-d', '--name', GATEWAY, '--network', `${NAME}_default`,
    '-p', `127.0.0.1:${port}:8000`, '--entrypoint', proxy[0], GATEWAY_IMAGE, ...proxy.slice(1),
  ], { stdio: 'ignore' });
}

/** Waits until the gateway answers on its port. */
async function waitGateway(port) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: `localhost:${port}` } })
      .then((response) => response.status < 500, () => false);
    if (ok) return;
    if (Date.now() > deadline) assert.fail('the gateway did not answer');
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

after(() => {
  if (!skip) {
    spawnSync('docker', ['rm', '-f', GATEWAY], { stdio: 'ignore' });
    spawnSync('docker', ['compose', '-p', NAME, 'down', '--remove-orphans'], { stdio: 'ignore' });
    spawnSync('docker', ['volume', 'rm', '-f', `${NAME}_data`], { stdio: 'ignore' });
  }
  rmSync(config, { recursive: true, force: true });
});

const SUITE = { skip, concurrency: 1, timeout: 900_000 };

describe('the CLI API of a Docker install, on the dashboard\'s address', SUITE, () => {
  test('a local install without a gateway: login → whoami → site status --server; /api/rpc split', async () => {
    const port = await freePort();
    const install = foliwakeDocker('install', NAME, '--image', IMAGE, '--port', String(port),
      '--owner-email', OWNER, '--pull', 'missing', '--no-interactive');
    assert.equal(install.code, 0, install.err + install.out);
    const target = { origin: `http://localhost:${port}`, port, ownerEmail: OWNER, homeText: HOME_TEXT };
    await cliFlowOn(target, install.out, { createSite: true });
  });

  test('the same through a gateway in front (Caddy on the instance\'s network)', { skip: gatewaySkip }, async () => {
    const port = await freePort();
    startGateway(port);
    const origin = `http://localhost:${port}`;
    const configure = foliwakeDocker('configure', NAME, '--public-origin', origin);
    assert.equal(configure.code, 0, configure.err + configure.out);
    await waitGateway(port);
    const link = foliwakeDocker('link', NAME);
    assert.equal(link.code, 0, link.err + link.out);
    // `docker link` prints the link in its own words; the flow reads the first start's.
    const url = /(http:\/\/\S+\/magic-link\/verify\S+)/.exec(link.out)?.[1];
    assert.ok(url, link.out);
    const startLog = `one-time sign-in link (docker link): ${url}`;
    await cliFlowOn({ origin, port, ownerEmail: OWNER, homeText: HOME_TEXT }, startLog, { createSite: false });
  });
});
