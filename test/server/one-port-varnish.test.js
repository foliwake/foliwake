// `foliwake server` with a Varnish of its own (src/server/one-port/varnish-vcl.ts): it writes the
// multi-site VCL where FOLIWAKE_CACHE_VCL_OUTPUT says, again when a site is created (no restart), with a
// purge token per site; a publication then BANs through FOLIWAKE_CACHE_URL with that site's token. The
// cache here is a stand-in that records BAN requests; the real Varnish runs in docker-varnish-it.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cliLogin, createSiteWithCli, publishFromProject, signInWithLink, waitReady } from './one-port-flow.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listening = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function freePort() {
  const probe = http.createServer();
  const port = await listening(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

/** Waits until `check()` is true (the VCL follows the site store within its reconcile interval). */
async function eventually(check, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(what);
    await sleep(250);
  }
}

describe('foliwake server writes the VCL of its own Varnish and BANs it', () => {
  let dir;
  let child;
  let cache;
  let client = null;
  let output = '';
  const bans = [];
  const target = { ownerEmail: 'owner@example.com', logs: async () => output };

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-one-port-varnish-'));
    // Node's HTTP server refuses the BAN method: the stand-in reads the request head itself.
    cache = net.createServer((socket) => {
      let head = '';
      socket.on('data', (chunk) => {
        head += chunk;
        if (!head.includes('\r\n\r\n')) return;
        const [line, ...fields] = head.split('\r\n\r\n')[0].split('\r\n');
        const header = (name) =>
          fields
            .find((f) => f.toLowerCase().startsWith(`${name}:`))
            ?.split(':')[1]
            .trim();
        if (line.startsWith('BAN ')) bans.push({ token: header('x-purge-token'), all: header('x-ban-all-html') });
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      });
    });
    const cachePort = await listening(cache);
    target.port = await freePort();
    target.origin = `http://localhost:${target.port}`;
    target.vcl = path.join(dir, 'varnish', 'default.vcl');
    const env = { ...process.env, NODE_NO_WARNINGS: '1' };
    for (const name of Object.keys(env)) if (name.startsWith('FOLIWAKE_')) delete env[name];
    delete env.MYTEST__PREVIEW_TOKEN;
    Object.assign(env, {
      FOLIWAKE_NO_UPDATE_CHECK: '1',
      FOLIWAKE_DATA_DIR: path.join(dir, 'data'),
      FOLIWAKE_PORT: String(target.port),
      FOLIWAKE_OWNER_EMAIL: target.ownerEmail,
      FOLIWAKE_CACHE_VCL_OUTPUT: target.vcl,
      FOLIWAKE_CACHE_URL: `http://127.0.0.1:${cachePort}`,
      FOLIWAKE_CACHE_BACKEND: `foliwake:${target.port}`,
    });
    child = spawn(process.execPath, [CLI, 'server'], { env });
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
    cache?.close();
    if (process.env.KEEP_TEST_DIR) console.log(`kept ${dir}`);
    else rmSync(dir, { recursive: true, force: true });
  });

  test('no site yet: a VCL that passes every host', async () => {
    target.startLog = await waitReady(target);
    await eventually(() => existsSync(target.vcl), 'the VCL is written at start');
    const vcl = readFileSync(target.vcl, 'utf8');
    assert.match(vcl, /^vcl 4\.1;/);
    assert.match(vcl, /backend unrouted \{\n {2}\.host = "foliwake";/);
    assert.doesNotMatch(vcl, /X-Ban-Site = "/);
  });

  test('a site created: in the VCL without a restart, with its token; its publication BANs with that token', async () => {
    const session = await signInWithLink(target, target.startLog);
    client = await cliLogin(target, session);
    await createSiteWithCli(client);
    await eventually(() => readFileSync(target.vcl, 'utf8').includes('"mytest"'), 'the new site is in the VCL');
    const vcl = readFileSync(target.vcl, 'utf8');
    const token = /X-Purge-Token == "([^"]+)"\) \{\n {6}set req\.http\.X-Ban-Site = "mytest";/.exec(vcl)?.[1];
    assert.ok(token, vcl);
    assert.match(vcl, /req\.http\.X-Site-Host == "mytest\.live\.localhost"/);
    await publishFromProject(client);
    await eventually(
      () => bans.some((ban) => ban.token === token),
      'the publication BANned with the site token',
      40_000,
    );
    assert.ok(
      bans.every((ban) => ban.token === token),
      'no other token is sent',
    );
  });
});
