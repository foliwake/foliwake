#!/usr/bin/env node
// Smoke test of the one-command image: the owner's flow against a real container.
//
//   docker build -f deploy/docker/Dockerfile -t foliwake:test .
//   node deploy/docker/smoke-test.mjs foliwake:test [port]
//
// Starts `docker run -d -p <port>:8080 -v <volume>:/data` with FOLIWAKE_PUBLIC_ORIGIN for that
// port, then: the log shows the ready line and the owner's one-time link → signing in with it
// (HTTP) → the dashboard → `foliwake login` from this checkout (device code, approved over HTTP)
// → `foliwake create mytest --create-site` from this checkout (sites.create on the container) → its
// pages published by the container's CLI (until `foliwake preview`/`publish` from the folder, #122/#123)
// → the site on mytest.live.localhost:<port> without a restart and, after the hand-over, its preview →
// `docker restart` keeps data, session and site. Removes its container and volume at the end.
// Needs Docker and a built checkout (pnpm build) for the host CLI. FOLIWAKE_SMOKE_CLI names the entry file of another
// one, such as the newest published version.
import { execFileSync } from 'node:child_process';

import {
  assertDashboard,
  assertDashboardLinks,
  assertLive,
  assertPreview,
  assertRestart,
  cliLogin,
  createSiteWithCli,
  publishFromProject,
  signInWithLink,
  waitReady,
} from '../../test/server/one-port-flow.js';

const image = process.argv[2] ?? 'foliwake:test';
const port = Number(process.argv[3] ?? 18480);
const name = `foliwake-smoke-${process.pid}`;
const volume = `${name}-data`;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const target = {
  origin: `http://localhost:${port}`,
  ownerEmail: 'owner@example.com',
  homeText: /<h1>Your Foliwake site is running<\/h1>/,
  port,
  logs: async () => {
    try {
      return execFileSync('docker', ['logs', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }
  },
  shell: async (script) => docker('exec', '-e', 'DATA=/data', name, 'sh', '-c', script),
  restart: async () => {
    docker('restart', name);
  },
};

const step = async (label, work) => {
  process.stdout.write(`- ${label} … `);
  const started = Date.now();
  await work();
  console.log(`ok (${Date.now() - started} ms)`);
};

let client = null;
try {
  docker('run', '-d', '--name', name, '-p', `127.0.0.1:${port}:8080`, '-e', `FOLIWAKE_PUBLIC_ORIGIN=http://localhost:${port}`, '-e', 'FOLIWAKE_OWNER_EMAIL=owner@example.com', '-v', `${volume}:/data`, image);
  let session;
  let startLog;
  await step('container starts; the log shows the address and the owner link', async () => {
    startLog = await waitReady(target);
  });
  await step('sign in with the link (HTTP); the dashboard knows the owner', async () => {
    session = await signInWithLink(target, startLog);
    await assertDashboard(target, session);
  });
  await step('foliwake login against the container (device code)', async () => {
    client = await cliLogin(target, session);
  });
  await step('foliwake create mytest --create-site: the site on the default storage', async () => {
    await createSiteWithCli(client);
  });
  await step('its pages previewed and published from the project folder; live on mytest.live.localhost without a restart', async () => {
    await publishFromProject(client);
    await assertLive(target);
  });
  await step('preview: closed without credentials; open after the hand-over', async () => {
    await assertPreview(target, session);
  });
  await step('the dashboard links preview and live on the published port, not 8080/8081', async () => {
    await assertDashboardLinks(target, session);
  });
  await step('docker restart keeps data, session and site; no new owner link', async () => {
    await assertRestart(target, session);
  });
  console.log('Smoke test passed.');
} catch (error) {
  console.error(`\nSmoke test FAILED: ${error.stack ?? error}\n--- container log ---\n${await target.logs()}`);
  process.exitCode = 1;
} finally {
  client?.close();
  try {
    docker('rm', '-f', name);
  } catch {}
  try {
    docker('volume', 'rm', volume);
  } catch {}
}
