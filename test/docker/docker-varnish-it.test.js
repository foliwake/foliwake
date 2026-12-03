// `foliwake docker install --cache varnish` against a real Docker engine, opt-in like docker-api.test.js:
// FOLIWAKE_DOCKER_IT_IMAGE=<a Foliwake server image on this engine>; Varnish is varnish:9.0.4 (pinned in
// config/docker/compose.varnish.yaml of @foliwake/cli), pulled if missing. A site created and published
// through the server is cached by the instance's Varnish (a second request is a hit) and its publication's BAN
// reaches it with the site's token (the publication's cache refresh completes).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cliLogin, createSiteWithCli, publishFromProject, request, signInWithLink } from '../server/one-port-flow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const IMAGE = process.env.FOLIWAKE_DOCKER_IT_IMAGE;
const dockerReady = () => spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const skip = !IMAGE
  ? 'set FOLIWAKE_DOCKER_IT_IMAGE to a Foliwake server image to run it'
  : !dockerReady()
    ? 'Docker is not available'
    : false;

const NAME = `fwvar-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`;
const config = mkdtempSync(path.join(os.tmpdir(), 'foliwake-docker-varnish-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function foliwakeDocker(...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: config };
  for (const key of Object.keys(env))
    if (key.startsWith('FOLIWAKE_STORAGE_') || key.startsWith('OTEL_')) delete env[key];
  const result = spawnSync(process.execPath, [CLI, 'docker', ...args], { env, encoding: 'utf8', timeout: 300_000 });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** GET through Varnish until it answers 200 (the VCL with the new site is reloaded within seconds). */
async function cachedPage(cachePort, url) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const page = await request(cachePort, url);
    if (page.status === 200 && page.headers['x-varnish']) return page;
    if (Date.now() > deadline) assert.fail(`Varnish answered ${page.status}: ${page.body.slice(0, 300)}`);
    await sleep(1000);
  }
}

after(() => {
  if (!skip) {
    spawnSync('docker', ['compose', '-p', NAME, 'down', '--remove-orphans'], { stdio: 'ignore' });
    spawnSync('docker', ['volume', 'rm', '-f', `${NAME}_data`, `${NAME}_vcl`], { stdio: 'ignore' });
  }
  rmSync(config, { recursive: true, force: true });
});

describe('a real instance with its own Varnish', { skip, concurrency: 1, timeout: 900_000 }, () => {
  test('install --cache varnish: a published page is cached, and the publication refreshes it', async () => {
    const [port, cachePort] = [await freePort(), await freePort()];
    const install = foliwakeDocker(
      'install',
      NAME,
      '--image',
      IMAGE,
      '--port',
      String(port),
      '--owner-email',
      'it@example.com',
      '--cache',
      'varnish',
      '--cache-port',
      String(cachePort),
      '--pull',
      'missing',
      '--no-interactive',
    );
    assert.equal(install.code, 0, install.out);
    const target = { origin: `http://localhost:${port}`, port, ownerEmail: 'it@example.com' };
    const session = await signInWithLink(target, install.out);
    const client = await cliLogin(target, session);
    try {
      await createSiteWithCli(client);
      await publishFromProject(client);
      const url = `http://mytest.live.localhost:${cachePort}/`;
      const first = await cachedPage(cachePort, url);
      assert.match(first.body, /<h1>Your Foliwake site is running<\/h1>/);
      const second = await request(cachePort, url);
      assert.match(second.headers['x-varnish'], /^\d+ \d+$/, 'the second request is a hit');
      const status = foliwakeDocker('status', NAME);
      assert.match(status.out, new RegExp(`Cache\\s+Varnish http://127\\.0\\.0\\.1:${cachePort}`));
    } finally {
      client.close();
    }
  });
});
