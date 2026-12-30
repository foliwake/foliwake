// A lost server comes back from its copy in a bucket, against a real Docker engine, a real S3 service (SeaweedFS) and
// the real `age` of the image; opt-in like instance-backup-it.test.js: FOLIWAKE_DOCKER_IT_IMAGE=<a Foliwake server
// image>. The other computer has backup.env, the private key and the image, nothing else.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createS3Store, ensureBucket } from '../../dist/store/index.js';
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
const S3_IMAGE = 'chrislusf/seaweedfs:4.48';
const isDockerReady = () => spawnSync('docker', ['version'], { stdio: 'ignore' }).status === 0;
const skip = !IMAGE
  ? 'set FOLIWAKE_DOCKER_IT_IMAGE to a Foliwake server image to run it'
  : !isDockerReady()
    ? 'Docker is not available'
    : false;

const NAME = `fwremote-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`;
const VOLUME = `${NAME}_data`;
const S3 = `${NAME}-s3`;
const BUCKET = 'copies';
const OWNER = { accessKeyId: 'fake-owner-id', secretAccessKey: 'obviously-fake-owner-secret' };
const KEY = { accessKeyId: 'fake-copies-id', secretAccessKey: 'obviously-fake-copies-secret' };

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-remote-it-')));
const folder = (...parts) => {
  const place = path.join(tmp, ...parts);
  mkdirSync(place, { recursive: true, mode: 0o700 });
  return place;
};
/** The settings of `foliwake docker` on the computer that is lost, and on the new one. */
const [LOST, NEW] = [folder('lost'), folder('new')];
const settingsOn = (computer) => path.join(computer, 'docker', NAME);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300_000, ...options });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}
function good(result) {
  assert.equal(result.code, 0, result.out);
  return result.out;
}
const docker = (...args) => good(run('docker', args));

function foliwakeDocker(...args) {
  const env = { ...process.env, FOLIWAKE_CONFIG_DIR: LOST };
  for (const key of Object.keys(env))
    if (key.startsWith('FOLIWAKE_STORAGE_') || key.startsWith('OTEL_')) delete env[key];
  return run(process.execPath, [CLI, 'docker', ...args], { env });
}

/** `foliwake <args>` in a container of its own that reaches the S3 service alone. */
function engine(mounts, ...args) {
  const volumes = Object.entries(mounts).flatMap(([target, source]) => ['-v', `${source}:${target}`]);
  return run('docker', ['run', '--rm', '--network', NAME, '--user', '0', ...volumes, IMAGE, ...args]);
}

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
    spawnSync('docker', ['rm', '-f', '-v', S3], { stdio: 'ignore' });
    spawnSync('docker', ['volume', 'rm', '-f', VOLUME], { stdio: 'ignore' });
    spawnSync('docker', ['network', 'rm', NAME], { stdio: 'ignore' });
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** The bucket, made by its owner; the key of the copies cannot make one. What its owner sees in it. */
async function startS3() {
  const port = await freePort();
  const credentials = ({ accessKeyId, secretAccessKey }) => [{ accessKey: accessKeyId, secretKey: secretAccessKey }];
  const rights = ['Read', 'Write', 'List'].map((right) => `${right}:${BUCKET}`);
  const identities = [
    { name: 'owner', credentials: credentials(OWNER), actions: ['Admin', 'Read', 'Write', 'List'] },
    { name: 'copies', credentials: credentials(KEY), actions: rights },
  ];
  const config = path.join(folder('s3'), 's3.json');
  writeFileSync(config, JSON.stringify({ identities }));
  docker('network', 'create', NAME);
  const server = ['server', '-dir=/data', '-ip=127.0.0.1', '-ip.bind=0.0.0.0', '-master.volumeSizeLimitMB=64'];
  const s3 = ['-volume.max=0', '-s3', '-s3.port=8333', '-s3.config=/etc/s3.json'];
  const where = ['--network', NAME, '-p', `127.0.0.1:${port}:8333`, '-v', `${config}:/etc/s3.json:ro`];
  docker('run', '-d', '--name', S3, ...where, S3_IMAGE, ...server, ...s3);
  const store = createS3Store({ endpoint: `http://127.0.0.1:${port}`, bucket: BUCKET, ...OWNER });
  for (let tried = 0; ; tried++) {
    try {
      await ensureBucket(store);
      return store;
    } catch (error) {
      if (tried > 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/** A pair of keys, made by the image's own program: the public key, and the private one's file. */
function makeKeys(name) {
  const [file, out] = [path.join(folder('keys'), name), path.join('/keys', name)];
  const made = docker(
    'run',
    '--rm',
    '--user',
    '0',
    '-v',
    `${folder('keys')}:/keys`,
    '--entrypoint',
    'age-keygen',
    IMAGE,
    '-o',
    out,
  );
  return { recipient: /age1[a-z0-9]+/.exec(made)[0], file };
}

function writeSettings(recipients) {
  const file = path.join(folder('secrets'), 'backup.env');
  const values = {
    ENDPOINT: `http://${S3}:8333`,
    BUCKET,
    ACCESS_KEY_ID: KEY.accessKeyId,
    SECRET_ACCESS_KEY: KEY.secretAccessKey,
    RECIPIENTS: recipients.join(','),
    INSTANCE: NAME,
  };
  const text = Object.entries(values).map(([name, value]) => `FOLIWAKE_BACKUP_${name}=${value}\n`);
  writeFileSync(file, text.join(''), { mode: 0o600 });
}

async function installWithSite(target) {
  const flags = ['--image', IMAGE, '--pull', 'missing', '--port', String(target.port), '--no-interactive'];
  good(foliwakeDocker('install', NAME, ...flags, '--owner-email', target.ownerEmail));
  const client = await cliLogin(target, await signInWithLink(target, await waitReady(target)));
  try {
    await createSiteWithCli(client);
    await publishFromProject(client);
  } finally {
    client.close();
  }
  await assertLive(target);
}

const SETTINGS = ['--settings', '/secrets/backup.env'];

describe('a lost server comes back from its copy in a bucket', { skip, concurrency: 1, timeout: 900_000 }, () => {
  test('check, back up, send, lose everything, fetch elsewhere, restore, start', async () => {
    const port = await freePort();
    const target = {
      port,
      origin: `http://localhost:${port}`,
      ownerEmail: 'it@example.com',
      homeText: /<h1>Your Foliwake site is running<\/h1>/,
      logs: async () => run('docker', ['compose', '-p', NAME, 'logs', '--no-log-prefix', 'foliwake']).out,
    };
    await installWithSite(target);
    const store = await startS3();
    const [mine, spare, stranger] = [makeKeys('mine.txt'), makeKeys('spare.txt'), makeKeys('stranger.txt')];
    writeSettings([mine.recipient, spare.recipient]);

    const onServer = {
      '/data': VOLUME,
      '/instance': settingsOn(LOST),
      '/backup': folder('backups'),
      '/secrets': folder('secrets'),
      '/state': folder('state'),
    };
    const checked = good(engine(onServer, 'data', 'backup-check', ...SETTINGS));
    assert.match(checked, /ok +A small encrypted object was uploaded in parts and read back/);
    assert.match(checked, /ok +The bucket is no storage of this server/);
    assert.match(checked, /ok +The service refuses a write whose condition does not hold/);
    good(
      engine(onServer, 'data', 'backup', '--out', '/backup/one.tar.gz', '--instance', '/instance', '--image', IMAGE),
    );
    const sent = engine(
      onServer,
      'data',
      'backup-send',
      '--from',
      '/backup/one.tar.gz',
      ...SETTINGS,
      '--state',
      '/state',
    );
    assert.match(good(sent), /Good copy: .*, uploaded and read back/);
    assert.equal(sent.out.includes(KEY.secretAccessKey), false);
    const archive = readFileSync(path.join(folder('backups'), 'one.tar.gz'));
    const record = JSON.parse((await store.get(`${NAME}/last-good.json`)).body.toString());
    const { body } = await store.get(record.readBack.object);
    assert.equal(body.subarray(0, 21).toString(), 'age-encryption.org/v1');
    assert.equal(body.includes(archive.subarray(5000, 5064)), false);
    assert.match(good(engine(onServer, 'data', 'backup-status', '--state', '/state')), /^Good: /);

    good(foliwakeDocker('remove', NAME, '--delete-data', '--yes'));
    rmSync(folder('backups'), { recursive: true });
    rmSync(folder('state'), { recursive: true });

    const elsewhere = { '/secrets': folder('secrets'), '/keys': folder('keys'), '/got': folder('got') };
    const fetching = ['data', 'backup-fetch', 'latest', ...SETTINGS, '--out', '/got/one.tar.gz', '--identity'];
    const refused = engine(elsewhere, ...fetching, '/keys/stranger.txt');
    assert.equal(refused.code, 1, `${stranger.recipient} is no recipient`);
    assert.match(refused.out, /private key does not open the copy/);
    assert.deepEqual(readdirSync(folder('got')), []);
    good(engine(elsewhere, ...fetching, '/keys/spare.txt'));
    assert.ok(readFileSync(path.join(folder('got'), 'one.tar.gz')).equals(archive));

    mkdirSync(settingsOn(NEW), { recursive: true, mode: 0o700 });
    assert.equal(existsSync(path.join(settingsOn(NEW), '.env')), false);
    const onNew = { '/data': VOLUME, '/instance': settingsOn(NEW), '/got': folder('got') };
    good(engine(onNew, 'data', 'restore', '--from', '/got/one.tar.gz', '--settings', '/instance'));
    good(run('docker', ['compose', 'up', '-d', '--wait'], { cwd: settingsOn(NEW) }));
    await assertLive(target);
  });
});
