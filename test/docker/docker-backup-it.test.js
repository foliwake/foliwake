// `foliwake docker backup|restore` against a real Docker engine, opt-in like docker-api.test.js:
// FOLIWAKE_DOCKER_IT_IMAGE=<a Foliwake server image on this engine>. An invitation made before the backup
// is there after the restore; one made after it is gone. The archive is private and holds no caches,
// SQLite side files or the start lock.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'src/cli/foliwake.js');
const IMAGE = process.env.FOLIWAKE_DOCKER_IT_IMAGE;
const dockerReady = () => spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const skip = !IMAGE
  ? 'set FOLIWAKE_DOCKER_IT_IMAGE to a Foliwake server image to run it'
  : !dockerReady()
    ? 'Docker is not available'
    : false;

const NAME = `fwbak-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`;
const config = mkdtempSync(path.join(os.tmpdir(), 'foliwake-docker-backup-'));

function foliwakeDocker(...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: config };
  for (const key of Object.keys(env))
    if (key.startsWith('FOLIWAKE_STORAGE_') || key.startsWith('OTEL_')) delete env[key];
  const result = spawnSync(process.execPath, [CLI, 'docker', ...args], { env, encoding: 'utf8', timeout: 300_000 });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

/** The invited addresses, read from the accounts database inside the running server. */
function invited() {
  const db = '/data/.foliwake.config.json.auth/accounts.sqlite';
  const query = [
    "const { DatabaseSync } = require('node:sqlite');",
    `const db = new DatabaseSync('${db}', { readOnly: true });`,
    "const rows = db.prepare('SELECT email FROM invitations').all();",
    'console.log(JSON.stringify(rows.map((row) => row.email)));',
  ].join('\n');
  const args = ['compose', '-p', NAME, 'exec', '-T', 'foliwake', 'node', '--no-warnings', '-e', query];
  return JSON.parse(execFileSync('docker', args, { encoding: 'utf8' }).trim().split('\n').at(-1)).sort();
}

const invite = (email) => foliwakeDocker('exec', NAME, '--', 'account', 'invite', '--email', email, '--role', 'author');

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
    spawnSync('docker', ['volume', 'rm', '-f', `${NAME}_data`], { stdio: 'ignore' });
  }
  rmSync(config, { recursive: true, force: true });
});

describe('docker backup and restore of a real instance', { skip, concurrency: 1, timeout: 900_000 }, () => {
  test('backup while running; restore --replace while stopped brings back the data of the backup', async () => {
    const install = foliwakeDocker(
      'install',
      NAME,
      '--image',
      IMAGE,
      '--port',
      String(await freePort()),
      '--owner-email',
      'it@example.com',
      '--pull',
      'missing',
      '--no-interactive',
    );
    assert.equal(install.code, 0, install.out);
    assert.equal(invite('before@example.com').code, 0);
    const file = path.join(config, 'backup.tar.gz');
    const backup = foliwakeDocker('backup', NAME, '--out', file);
    assert.equal(backup.code, 0, backup.out);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const listed = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' });
    assert.match(listed, /foliwake\.config\.json/);
    assert.doesNotMatch(listed, /-wal$|-shm$|\.first-start\.lock/m);
    assert.equal(invite('after@example.com').code, 0);
    assert.deepEqual(invited(), ['after@example.com', 'before@example.com']);
    const running = foliwakeDocker('restore', NAME, '--from', file, '--replace', '--yes');
    assert.notEqual(running.code, 0);
    assert.match(running.out, /is running: stop it first/);
    assert.equal(foliwakeDocker('stop', NAME).code, 0);
    const restored = foliwakeDocker('restore', NAME, '--from', file, '--replace', '--yes');
    assert.equal(restored.code, 0, restored.out);
    assert.equal(foliwakeDocker('start', NAME).code, 0);
    assert.deepEqual(invited(), ['before@example.com'], 'the data of the backup, not what came after it');
  });
});
