#!/usr/bin/env node
// Whether a published `foliwake` command line works with an engine image:
//
//   FOLIWAKE_SMOKE_CLI=<its dist/bin.js> node deploy/docker/published-cli-test.mjs <image in a registry> [port]
//
// `foliwake docker install` of the image → signing in with the printed link → `foliwake login` → `foliwake page check`
// of a new project, which runs the engine of the instance on it → `foliwake create --create-site`, `preview` and
// `publish` → the site is live. The instance and its data are removed at the end. Needs Docker with Compose; no build
// of this checkout. What it does not try is on the checklist of a release (.github/PULL_REQUEST_TEMPLATE.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertLive,
  checkLocalProject,
  cliLogin,
  createSiteWithCli,
  publishFromProject,
  signInWithLink,
} from '../../test/server/one-port-flow.js';

const CLI = process.env.FOLIWAKE_SMOKE_CLI;
const image = process.argv[2];
const port = process.argv[3] ?? '18481';
if (!CLI || !image) {
  console.error('usage: FOLIWAKE_SMOKE_CLI=<dist/bin.js> node deploy/docker/published-cli-test.mjs <image> [port]');
  process.exit(2);
}

const name = `fwcli-${process.pid}`;
const config = mkdtempSync(path.join(os.tmpdir(), 'foliwake-published-cli-'));
const target = {
  origin: `http://localhost:${port}`,
  port: Number(port),
  ownerEmail: 'owner@example.com',
  homeText: /<h1>Your Foliwake site is running<\/h1>/,
};

function foliwake(...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: config };
  const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 600_000 });
  assert.equal(run.status, 0, `foliwake ${args.join(' ')}\n${run.stdout}\n${run.stderr}`);
  return run.stdout;
}

const install = () =>
  foliwake(
    'docker',
    'install',
    name,
    '--image',
    image,
    '--port',
    port,
    '--owner-email',
    target.ownerEmail,
    '--no-interactive',
  );

/** The image that the server of the instance really runs has the digest that was asked for. */
function assertImage() {
  const format = ['--format', '{{.Config.Image}}'];
  const args = ['ps', '--quiet', '--filter', `label=com.docker.compose.project=${name}`];
  const id = spawnSync('docker', args, { encoding: 'utf8' }).stdout.trim();
  const { stdout } = spawnSync('docker', ['inspect', ...format, id], { encoding: 'utf8' });
  assert.equal(stdout.trim(), image);
}

async function step(label, work) {
  console.log(`- ${label}`);
  return work();
}

let client = null;
try {
  console.log(foliwake('--version').trim());
  const printed = await step(`foliwake docker install --image ${image}`, install);
  await step('the instance runs this very image', assertImage);
  const session = await step('sign in with the printed link', () => signInWithLink(target, printed));
  client = await step('foliwake login', () => cliLogin(target, session));
  console.log(await step('foliwake page check of a new project', () => checkLocalProject(client)));
  await step('foliwake create --create-site', () => createSiteWithCli(client));
  await step('foliwake preview and foliwake publish', () => publishFromProject(client));
  await step('the site is live', () => assertLive(target));
  console.log('The published command line works with this image.');
} catch (error) {
  console.error(`FAILED: ${error.stack ?? error}`);
  const { stdout, stderr } = spawnSync('docker', ['compose', '-p', name, 'logs'], { encoding: 'utf8' });
  console.error(`--- log of the instance ---\n${stdout}${stderr}`);
  process.exitCode = 1;
} finally {
  client?.close();
  spawnSync(process.execPath, [CLI, 'docker', 'remove', name, '--delete-data', '--yes'], {
    env: { ...process.env, FOLIWAKE_CONFIG_DIR: config },
    stdio: 'inherit',
  });
  rmSync(config, { recursive: true, force: true });
}
