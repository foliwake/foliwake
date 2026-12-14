// File-layer slice 4c acceptance: a 300 MB MP3 uploads in 16 MiB parts with flat memory on the server, which is
// killed in the middle of a part and started again; the client resumes from the part the session expects and sends
// only the rest (on the spool path the restarted process holds no parts, so that is the whole file again); a second
// upload finds the file present and sends 0 bytes; the stored object has the file's SHA-256.
// The server is a child process (upload-server.mjs) that measures its own heap plus buffers and resident set. On the
// local folder store (the Docker default) the parts spool to the server's scratch disk; on SeaweedFS they go to the
// store's multipart upload and the running hash lives in the session record. The site raises `files.limits.audio`
// to 400 MB under an installation ceiling of 400 MB (the 4a limit layers; no default changes).
// SeaweedFS: unreachable → the S3 case FAILS; FOLIWAKE_SKIP_STORE=1 → it skips.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { uploadFile } from '../../dist/files/upload/client.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { createTestBucket, s3Environment } from '../store/helpers.js';

const MB = 1024 * 1024;
const PART = 16 * MB;
const SIZE = 300 * MB;
/** Far below the file and a few parts: the file is never held whole on the server. */
const FLAT_HEAP_MEGABYTES = 80;
const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'upload-server.mjs');
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-upload-memory-')));
after(() => {
  closeLocalStores();
  rmSync(base, { recursive: true, force: true });
});
const env = await s3Environment();

async function writeMp3(file) {
  const hash = createHash('sha256');
  async function* pieces() {
    for (let offset = 0; offset < SIZE; offset += MB) {
      const piece = Buffer.alloc(MB, (offset / MB) % 251);
      if (offset === 0) piece.write('ID3', 0, 'latin1');
      hash.update(piece);
      yield piece;
    }
  }
  await pipeline(pieces(), createWriteStream(file));
  return { path: file, sha256: hash.digest('hex'), bytes: SIZE, ext: 'mp3' };
}

/** Starts the server; resolves with it once it listens. */
function startServer(settings) {
  const child = fork(server, [], {
    execArgv: ['--expose-gc'],
    env: { ...process.env, FOLIWAKE_UPLOAD_SERVER: JSON.stringify(settings) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  // The IPC channel alone does not keep this process waiting for the answer: a timer does, until a deadline; a server
  // that exits meanwhile fails the question.
  const ask = (message, field) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => settle(new Error(`no answer to ${message} within 60 s`)), 60_000);
      const exited = () => settle(new Error(`the upload server exited before it answered ${message}`));
      const answer = (reply) => reply[field] !== undefined && settle(null, reply[field]);
      function settle(error, value) {
        clearTimeout(deadline);
        child.off('message', answer);
        child.off('exit', exited);
        if (error) reject(error);
        else resolve(value);
      }
      child.on('message', answer);
      child.once('exit', exited);
      child.send(message);
    });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the upload server exited (${code})`)));
    child.on('message', (message) => {
      if (message.ready)
        resolve({
          child,
          base: message.base,
          key: message.key,
          reset: () => ask('reset', 'reset'),
          report: () => ask('report', 'report'),
        });
    });
  });
}

// Ended: by its own exit, or by a signal (a SIGKILL leaves exitCode null).
const stopped = (child) =>
  new Promise((resolve) =>
    child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve),
  );

/**
 * A fetch whose request for part `n` declares the whole part, sends half of it, calls `onHalf` and never sends the
 * rest (node:http: fetch sends a streamed body without a Content-Length, which the routes refuse).
 */
function halfOfPart(n, onHalf) {
  return (url, init) => {
    if (!String(url).endsWith(`/parts/${n}`)) return fetch(url, init);
    const headers = { ...init.headers, 'content-length': String(init.body.length) };
    return new Promise((_resolve, reject) => {
      const sending = http.request(url, { method: 'PUT', headers });
      sending.on('error', reject);
      sending.write(init.body.subarray(0, init.body.length / 2), () => onHalf().catch(reject));
    });
  };
}

async function sha256Stored(store, key) {
  const found = await store.getStream(key);
  const hash = createHash('sha256');
  for await (const piece of found.stream) hash.update(piece);
  return hash.digest('hex');
}

/** The session of the upload, as the store holds it after five parts: spooled, or multipart with its running hash. */
const sessionOf = async (store, file) => {
  const claim = JSON.parse((await store.get(`uploads/claims/${file.sha256}.mp3.json`)).body);
  return JSON.parse((await store.get(`uploads/${claim.session}.json`)).body);
};

/**
 * Waits until the server works on part `n`: on the multipart path it reserved a store part for it; on the spool
 * path its temporary file is there and has bytes in it.
 */
async function untilPartBegun(store, file, settings, n) {
  const begun = async () => {
    const session = await sessionOf(store, file);
    if (settings.mode === 's3') return (session.storePartsUsed ?? 0) >= n;
    const processes = await readdir(settings.scratchDir).catch(() => []);
    if (processes.length !== 1) return false; // the server's own folder, once it made it
    const dir = path.join(settings.scratchDir, processes[0], session.id);
    const names = await readdir(dir).catch(() => []);
    const attempt = names.find((name) => name.startsWith(`${n}.`) && name.endsWith('.tmp'));
    return attempt !== undefined && statSync(path.join(dir, attempt)).size > 0;
  };
  for (let waited = 0; !(await begun()); waited += 50) {
    if (waited > 10_000) throw new Error(`part ${n} never began on the server`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function assertSessionTravels(store, file, mode) {
  const session = await sessionOf(store, file);
  assert.equal(session.parts.length, 5);
  assert.equal(session.mode, mode === 's3' ? 'multipart' : 'spool');
  if (mode !== 's3') return;
  assert.ok(session.storeUploadId, 'the store multipart upload began');
  assert.equal(session.hash.bytes, 5 * PART, 'the running hash covers five parts');
}

const clientOf = (running, extra = {}) => ({ origin: running.base, site: 'acme', token: running.key, ...extra });

/**
 * The first run: part 6 goes out half (8 MiB of 16), then stalls; the server is checked, measured and killed in the
 * middle of it. Answers the server's memory growth and its key.
 */
async function interruptedRun(settings, store, file) {
  const first = await startServer(settings);
  let memory;
  const killMidPart = async () => {
    await untilPartBegun(store, file, settings, 6);
    await assertSessionTravels(store, file, settings.mode);
    memory = await first.report();
    first.child.kill('SIGKILL');
  };
  try {
    await first.reset();
    await assert.rejects(uploadFile(clientOf(first, { fetch: halfOfPart(6, killMidPart) }), file));
    assert.ok(memory, 'the server was killed in the middle of part 6');
  } finally {
    first.child.kill('SIGKILL');
    await stopped(first.child);
  }
  return { memory, key: first.key };
}

/** The resumed run on a new server: the rest of the file, then a second upload that sends nothing. */
async function resumedRun(settings, store, file, key) {
  // The multipart path resumes from the store alone; the spool path's parts stay with the process that was killed.
  const second = await startServer({ ...settings, key });
  try {
    await second.reset();
    const resumed = await uploadFile(clientOf(second), file);
    const memory = await second.report();
    // Multipart: parts 1 to 5 were taken before the kill; part 6, half received, is sent again whole, then the rest.
    // Spool: the new process holds none of the parts, so the session goes back to part 1 and the file is sent again.
    const sent = settings.mode === 's3' ? SIZE - 5 * PART : SIZE;
    assert.deepEqual(resumed, { status: 'present', sent });
    assert.deepEqual(await uploadFile(clientOf(second), file), { status: 'present', sent: 0 });
    assert.equal(await sha256Stored(store, `media/${file.sha256}.mp3`), file.sha256);
    return memory;
  } finally {
    second.child.kill();
    await stopped(second.child);
  }
}

async function acceptance(settings, store) {
  const file = await writeMp3(path.join(base, `${settings.mode}.mp3`));
  const first = await interruptedRun(settings, store, file);
  const resumed = await resumedRun(settings, store, file, first.key);
  console.log(
    `# ${settings.mode}: first run ${JSON.stringify(first.memory)} MB, resumed ${JSON.stringify(resumed)} MB`,
  );
  for (const growth of [first.memory.heap, resumed.heap]) {
    assert.ok(growth < FLAT_HEAP_MEGABYTES, `heap and buffers grew by ${growth} MB for a ${SIZE / MB} MB file`);
  }
  assert.ok(resumed.rss < SIZE / MB / 2, `the resident set grew by ${resumed.rss} MB`);
}

describe('300 MB upload, killed and resumed, flat memory', { timeout: 600_000 }, () => {
  test('local folder store (spool path)', { timeout: 300_000 }, async () => {
    const folder = path.join(base, 'storage');
    const settings = {
      mode: 'local',
      folder,
      authDir: mkdtempSync(path.join(base, 'auth-')),
      scratchDir: path.join(base, 'scratch-local'),
    };
    mkdirSync(folder, { recursive: true });
    const store = () =>
      openStore({
        endpoint: pathToFileURL(folder).href,
        bucket: 'site',
        region: 'us-east-1',
        accessKeyId: 'x',
        secretAccessKey: 'x',
      });
    await acceptance(settings, store());
  });

  describe('SeaweedFS (multipart path)', { skip: env.skip }, () => {
    let bucket;
    before(async () => (bucket = await createTestBucket(env)));
    after(async () => bucket?.cleanup());
    test('S3 store', { timeout: 300_000 }, async () => {
      const settings = {
        mode: 's3',
        s3: bucket.config,
        authDir: mkdtempSync(path.join(base, 'auth-')),
        scratchDir: path.join(base, 'scratch-s3'),
      };
      await acceptance(settings, bucket.makeStore({ timeoutMs: 60_000 }));
    });
  });
});
