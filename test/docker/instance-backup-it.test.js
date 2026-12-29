// One archive brings a lost instance back, against a real Docker engine; opt-in like docker-backup-it.test.js:
// FOLIWAKE_DOCKER_IT_IMAGE=<a Foliwake server image on this engine>. An instance with a published site is backed up
// while it runs and is asked for pages, removed with its data, and restored into a fresh volume with its settings.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertLive,
  cliLogin,
  createSiteWithCli,
  publishFromProject,
  signInWithLink,
  waitReady,
} from '../server/one-port-flow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const IMAGE = process.env.FOLIWAKE_DOCKER_IT_IMAGE;
const dockerReady = () => spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const skip = !IMAGE
  ? 'set FOLIWAKE_DOCKER_IT_IMAGE to a Foliwake server image to run it'
  : !dockerReady()
    ? 'Docker is not available'
    : false;

const NAME = `fwinst-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`;
const VOLUME = `${NAME}_data`;
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-instance-it-')));
const BACKUPS = path.join(tmp, 'backups');
/** The settings of `foliwake docker` on the computer that is lost, and on the new one. */
const LOST = path.join(tmp, 'lost');
const NEW = path.join(tmp, 'new');
const settingsOn = (computer) => path.join(computer, 'docker', NAME);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300_000, ...options });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

function foliwakeDocker(computer, ...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: computer };
  for (const key of Object.keys(env))
    if (key.startsWith('FOLIWAKE_STORAGE_') || key.startsWith('OTEL_')) delete env[key];
  return run(process.execPath, [CLI, 'docker', ...args], { env });
}

/** The same as `run`, while this process goes on. */
function start(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'utf8', timeout: 300_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, out: `${stdout}${stderr}` });
    });
  });
}

/** `foliwake <args>` in a container of its own: the volume, the settings and the backups, no network. */
function helperArgs(computer, args) {
  const mounts = [`${VOLUME}:/data`, `${settingsOn(computer)}:/instance`, `${BACKUPS}:/backup`].flatMap((mount) => [
    '-v',
    mount,
  ]);
  return ['run', '--rm', '--network', 'none', '--user', '0', ...mounts, IMAGE, ...args];
}

const inHelper = (computer, ...args) => run('docker', helperArgs(computer, args));

const compose = (...args) => run('docker', ['compose', ...args], { cwd: settingsOn(NEW) });
const isRunning = () =>
  execFileSync('docker', ['ps', '-q', '-f', `name=^${NAME}-`], { encoding: 'utf8' }).trim() !== '';

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

after(() => {
  if (!skip) {
    spawnSync('docker', ['compose', '-p', NAME, 'down', '--remove-orphans'], { stdio: 'ignore' });
    spawnSync('docker', ['volume', 'rm', '-f', VOLUME], { stdio: 'ignore' });
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function installWithSite(target) {
  const flags = ['--image', IMAGE, '--pull', 'missing', '--port', String(target.port), '--no-interactive'];
  const install = foliwakeDocker(LOST, 'install', NAME, ...flags, '--owner-email', target.ownerEmail);
  assert.equal(install.code, 0, install.out);
  const session = await signInWithLink(target, await waitReady(target));
  const client = await cliLogin(target, session);
  try {
    await createSiteWithCli(client);
    await publishFromProject(client);
  } finally {
    client.close();
  }
  await assertLive(target);
}

/** Asks for the live page again and again until `work` is done; how many times every answer was the page. */
async function whileVisited(target, work) {
  let isDone = false;
  let visits = 0;
  const visiting = (async () => {
    for (; !isDone; visits++) await assertLive(target);
  })();
  const before = visits;
  const result = await work().finally(() => (isDone = true));
  await visiting;
  return { result, visits: visits - before };
}

describe('an instance that is lost comes back from one archive', { skip, concurrency: 1, timeout: 900_000 }, () => {
  test('backup while running, remove everything, restore, compare, start', async () => {
    const port = await freePort();
    const target = {
      port,
      origin: `http://localhost:${port}`,
      ownerEmail: 'it@example.com',
      homeText: /<h1>Your Foliwake site is running<\/h1>/,
      logs: async () => run('docker', ['compose', '-p', NAME, 'logs', '--no-log-prefix', 'foliwake']).out,
    };
    await installWithSite(target);
    mkdirSync(BACKUPS);
    mkdirSync(settingsOn(NEW), { recursive: true, mode: 0o700 });
    const flags = ['--instance', '/instance', '--image', IMAGE];
    const { result: made, visits } = await whileVisited(target, () =>
      start('docker', helperArgs(LOST, ['data', 'backup', '--out', '/backup/one.tar.gz', ...flags])),
    );
    assert.equal(made.code, 0, made.out);
    assert.ok(visits > 5, `the live page was read ${visits} times during the backup`);
    assert.doesNotMatch(made.out, /not used/, 'an idle server that is only read does not disturb the copy');
    const archive = path.join(BACKUPS, 'one.tar.gz');
    assert.equal(statSync(archive).mode & 0o777, 0o600);
    const env = readFileSync(path.join(settingsOn(LOST), '.env'), 'utf8');

    const invite = ['--', 'account', 'invite', '--email', 'later@example.com', '--role', 'author'];
    assert.equal(
      foliwakeDocker(LOST, 'exec', NAME, ...invite).code,
      0,
      'the server still writes after a backup made as root',
    );
    const plain = foliwakeDocker(LOST, 'backup', NAME, '--out', path.join(BACKUPS, 'plain.tar.gz'));
    assert.equal(plain.code, 0, plain.out);

    const over = inHelper(NEW, 'data', 'restore', '--from', '/backup/one.tar.gz', '--settings', '/instance');
    assert.notEqual(over.code, 0);
    assert.match(over.out, /is not empty/);

    const removed = foliwakeDocker(LOST, 'remove', NAME, '--delete-data', '--yes');
    assert.equal(removed.code, 0, removed.out);
    assert.equal(existsSync(path.join(settingsOn(NEW), '.env')), false, 'the refused restore wrote no settings');

    const restored = inHelper(NEW, 'data', 'restore', '--from', '/backup/one.tar.gz', '--settings', '/instance');
    assert.equal(restored.code, 0, restored.out);
    assert.match(restored.out, /The server is NOT started/);
    assert.ok(restored.out.includes(`in the image ${IMAGE}`), restored.out);
    assert.equal(isRunning(), false);
    assert.equal(readFileSync(path.join(settingsOn(NEW), '.env'), 'utf8'), env);
    assert.equal(statSync(path.join(settingsOn(NEW), '.env')).mode & 0o777, 0o600);

    const compared = compose('run', '--rm', '--no-deps', 'foliwake', 'data', 'compare');
    assert.equal(compared.code, 0, compared.out);
    assert.match(compared.out, /mytest live: the same, sr_/);
    assert.equal(isRunning(), false);

    const started = compose('up', '-d', '--wait');
    assert.equal(started.code, 0, started.out);
    await assertLive(target);
    const status = foliwakeDocker(NEW, 'status', NAME);
    assert.equal(status.code, 0, status.out);
  });
});
