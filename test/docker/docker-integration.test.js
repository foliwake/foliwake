// `foliwake docker` against a real Docker engine, opt-in: FOLIWAKE_DOCKER_IT_IMAGE=<a Foliwake
// server image on this engine> (for example one built from deploy/docker/Dockerfile). The CLI
// runs as a process with its own FOLIWAKE_CONFIG_DIR; the instance has a unique name and is
// removed, data included, at the end whatever happened. Path: install → list → owner sign-in,
// `foliwake login`, `create --create-site` → status → stop/start → update (same image; a local
// build must fail to pull) → configure → remove keeping data → list "data only" →
// remove --delete-data.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cliLogin, createSiteWithCli, signInWithLink } from '../server/one-port-flow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const IMAGE = process.env.FOLIWAKE_DOCKER_IT_IMAGE;
const dockerReady = () => spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status === 0;
const skip = !IMAGE ? 'set FOLIWAKE_DOCKER_IT_IMAGE to a Foliwake server image to run it' : !dockerReady() ? 'Docker is not available' : false;

const NAME = `fwit-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`;
const config = mkdtempSync(path.join(os.tmpdir(), 'foliwake-docker-it-'));

function foliwake(...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: config };
  for (const key of Object.keys(env)) if (key.startsWith('FOLIWAKE_STORAGE_') || key.startsWith('OTEL_')) delete env[key];
  const result = spawnSync(process.execPath, [CLI, 'docker', ...args], { env, encoding: 'utf8', timeout: 300_000 });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

after(() => {
  if (!skip) {
    spawnSync('docker', ['compose', '-p', NAME, 'down', '--remove-orphans'], { stdio: 'ignore' });
    for (const volume of [`${NAME}_data`, `${NAME}_jaeger-data`]) spawnSync('docker', ['volume', 'rm', '-f', volume], { stdio: 'ignore' });
  }
  rmSync(config, { recursive: true, force: true });
});

/** A port the system has free on 127.0.0.1 now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(String(port)));
    });
  });
}

const PATH_TITLE = 'a real instance: install → list → create --create-site → status → stop/start → update → configure → remove';

test(PATH_TITLE, { skip, timeout: 900_000 }, async () => {
  const port = await freePort();
  const install = foliwake('install', NAME, '--image', IMAGE, '--port', port, '--owner-email', 'it@example.com', '--pull', 'missing', '--no-interactive');
  assert.equal(install.code, 0, install.err + install.out);
  assert.match(install.out, new RegExp(`Foliwake is ready at http://localhost:${port}/`));
  assert.match(install.out, /one-time sign-in link \(15 minutes\): http:\/\/localhost:\d+\/auth\/api\/magic-link\/verify\?token=/);
  const dir = path.join(config, 'docker', NAME);
  assert.equal(statSync(path.join(dir, '.env')).mode & 0o777, 0o600);

  const list = foliwake('list', '--json');
  assert.equal(list.code, 0, list.err);
  const mine = JSON.parse(list.out).instances.find((instance) => instance.name === NAME);
  assert.equal(mine.status, 'running, healthy');
  assert.equal(mine.address, `http://localhost:${port}`);

  // The owner's flow on the instance: the printed link, `foliwake login`, then `create --create-site`
  // (sites.create with release 1, which needs the engine's site-kit/ in the image).
  const target = { origin: `http://localhost:${port}`, port: Number(port), ownerEmail: 'it@example.com' };
  const session = await signInWithLink(target, install.out);
  const client = await cliLogin(target, session);
  try {
    await createSiteWithCli(client);
  } finally {
    client.close();
  }

  const status = foliwake('status', NAME);
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, new RegExp(`127\\.0\\.0\\.1:${port} → foliwake:8080`));

  assert.equal(foliwake('stop', NAME).code, 0);
  assert.match(foliwake('status', NAME).out, /Status\s+stopped/);
  const start = foliwake('start', NAME);
  assert.equal(start.code, 0, start.err);

  // A local build cannot be checked against a registry: update then fails and changes nothing.
  const digests = execFileSync('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', IMAGE], { encoding: 'utf8' }).trim();
  const update = foliwake('update', NAME);
  if (digests === '[]' || digests === 'null') {
    assert.equal(update.code, 1, update.err + update.out);
    assert.match(update.err, /Could not pull/);
    assert.match(foliwake('status', NAME).out, /Status\s+running/);

  // Compose itself checks each write: an operator's quote left open above the block is refused, and
  // the .env stays exactly as it was.
  const envFile = path.join(dir, '.env');
  const opened = `MY_OPEN='never closed\n${readFileSync(envFile, 'utf8')}`;
  writeFileSync(envFile, opened);
  const refusedWrite = foliwake('configure', NAME, '--domain', 'other.test');
  assert.equal(refusedWrite.code, 2, refusedWrite.err + refusedWrite.out);
  assert.match(refusedWrite.err, /Compose cannot read the settings|Compose does not read/);
  assert.equal(readFileSync(envFile, 'utf8'), opened);
  writeFileSync(envFile, opened.slice(opened.indexOf('\n') + 1));
    // Pinning a local build by its id (the rollback path for local builds) works with --pull missing.
    const id = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', IMAGE], { encoding: 'utf8' }).trim();
    const pinned = foliwake('update', NAME, '--image', id, '--pull', 'missing');
    assert.equal(pinned.code, 0, pinned.err + pinned.out);
  } else {
    assert.equal(update.code, 0, update.err + update.out);
    assert.match(update.out, /already up to date/);
  }

  const configure = foliwake('configure', NAME, '--domain', 'example.test');
  assert.equal(configure.code, 0, configure.err + configure.out);
  assert.match(foliwake('status', NAME).out, /Status\s+running/);

  const refused = foliwake('remove', NAME);
  assert.equal(refused.code, 2, 'without a terminal remove needs --yes');
  const removed = foliwake('remove', NAME, '--yes');
  assert.equal(removed.code, 0, removed.err);
  assert.match(removed.out, new RegExp(`Data kept in ${NAME}_data`));
  const dataOnly = JSON.parse(foliwake('list', '--json').out).instances.find((instance) => instance.name === NAME);
  assert.equal(dataOnly.status, 'data only');
  assert.equal(spawnSync('docker', ['volume', 'inspect', `${NAME}_data`]).status, 0, 'the data volume is still there');

  const gone = foliwake('remove', NAME, '--delete-data', '--yes');
  assert.equal(gone.code, 0, gone.err);
  assert.notEqual(spawnSync('docker', ['volume', 'inspect', `${NAME}_data`], { stdio: 'ignore' }).status, 0, 'the data volume is deleted');
  assert.equal(JSON.parse(foliwake('list', '--json').out).instances.find((instance) => instance.name === NAME), undefined);
});
