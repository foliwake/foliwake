// An engine that carries version.json, as the image does, run as people run it: `--version`, the log of the server,
// its version over HTTP, the record of its start, and the readers of older releases.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { z } from 'zod';

import { manifestOf } from '../../dist/server/backup/manifest.js';
import { request } from '../server/one-port-flow.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI_PACKAGE = path.dirname(createRequire(import.meta.url).resolve('@foliwake/cli/package.json'));
const COMMAND_LINE = JSON.parse(readFileSync(path.join(CLI_PACKAGE, 'package.json'), 'utf8')).version;
const COMMIT = `27abf9a${'0'.repeat(33)}`;
const OFFICIAL = { kind: 'main', commit: COMMIT, position: 52, release: null };
const VERSION = 'unreleased (27abf9a)';
const TIMEOUT = 60_000;
const run = promisify(execFile);

let tmp;
let engine;

/** The engine without its sources, as the image has it: the compiled code is copied, so it finds its own folder. */
async function engineFolder(target) {
  const copied = ['dist', 'package.json', 'src/bootstrap', 'src/cli/foliwake.js', 'site-kit', 'foliwake.plugins.json'];
  for (const name of copied) {
    await cp(path.join(ROOT, name), path.join(target, name), { recursive: true, mode: constants.COPYFILE_FICLONE });
  }
  await symlink(path.join(ROOT, 'node_modules'), path.join(target, 'node_modules'));
}

function envOf(more = {}) {
  const inherited = Object.entries(process.env).filter(
    ([name]) => !name.startsWith('FOLIWAKE_') || ['FOLIWAKE_HOST_LEDGER_DIR', 'FOLIWAKE_CONFIG_DIR'].includes(name),
  );
  return { ...Object.fromEntries(inherited), NODE_NO_WARNINGS: '1', ...more };
}

const foliwake = (args, options = {}) =>
  run(process.execPath, [path.join(engine, 'src/cli/foliwake.js'), ...args], {
    env: envOf(),
    timeout: TIMEOUT,
    ...options,
  });

const writeVersion = (value) => writeFile(path.join(engine, 'version.json'), JSON.stringify(value));

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'foliwake-engine-version-'));
  engine = path.join(tmp, 'app');
  await engineFolder(engine);
  await writeVersion(OFFICIAL);
});
after(() => rm(tmp, { recursive: true, force: true }));

test('`foliwake --version` names the engine and the command line; the help names the same engine', async () => {
  const { stdout } = await foliwake(['--version']);
  assert.equal(stdout, `foliwake engine ${VERSION}, command line ${COMMAND_LINE}\n`);
  assert.ok((await foliwake(['--help'])).stdout.includes(`foliwake/${VERSION} `));
});

test('the key of the page cache does not change with version.json', async () => {
  const module = pathToFileURL(path.join(engine, 'dist/content/page-cache.js')).href;
  const script = `const { pageCacheContext } = await import(${JSON.stringify(module)});
    console.log(pageCacheContext('test', { a: 1 }));`;
  const key = async () => (await run(process.execPath, ['--input-type=module', '-e', script], { env: envOf() })).stdout;
  const official = await key();
  assert.match(official, /^[0-9a-f]{64}\n$/);
  try {
    await rm(path.join(engine, 'version.json'));
    assert.equal(await key(), official);
  } finally {
    await writeVersion(OFFICIAL);
  }
});

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

/** Ends a child and waits for it; after 10 s by force. */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(force);
}

/** Resolves with the whole log once the line of the ready server is complete with what follows it. */
function readyLog(child) {
  return new Promise((resolve, reject) => {
    let log = '';
    const fail = (why) => reject(new Error(`${why}:\n${log}`));
    const timer = setTimeout(() => fail('the server did not become ready'), TIMEOUT);
    child.once('exit', () => {
      clearTimeout(timer);
      fail('the server ended');
    });
    child.stderr.on('data', (chunk) => (log += chunk));
    child.stdout.on('data', (chunk) => {
      log += chunk;
      if (!log.includes('\nCLI: ')) return;
      clearTimeout(timer);
      resolve(log);
    });
  });
}

describe('a server of that engine', () => {
  let child;
  let log;
  let port;
  let data;
  before(async () => {
    port = await freePort();
    data = path.join(tmp, 'data');
    const env = envOf({
      FOLIWAKE_DATA_DIR: data,
      FOLIWAKE_PORT: String(port),
      FOLIWAKE_OWNER_EMAIL: 'owner@example.com',
    });
    child = spawn(process.execPath, [path.join(engine, 'src/cli/foliwake.js'), 'server'], { env });
    log = await readyLog(child);
  });
  after(async () => {
    if (child) await stop(child);
  });

  test('says which engine it is in the first line of its log', () => {
    assert.equal(log.split('\n')[0], `Foliwake engine ${VERSION}`);
  });

  test('the released command line still finds the ready line and the sign-in link after it', async () => {
    const reader = await readFile(path.join(CLI_PACKAGE, 'dist/docker/install.js'), 'utf8');
    const ready = /const READY = '([^']+)';/.exec(reader)?.[1];
    assert.equal(ready, 'Foliwake is ready at ');
    const block = log.slice(log.lastIndexOf(ready));
    assert.equal(log.split(ready).length, 2, 'one ready line');
    assert.ok(block.startsWith(`${ready}http://localhost:${port}/ (listening on `), block);
    assert.match(block, /one-time sign-in link \([^)]*\): (\S+)/);
  });

  test('answers it at /api/version', async () => {
    const response = await request(port, `http://localhost:${port}/api/version`);
    assert.equal(JSON.parse(response.body).engine, VERSION);
  });

  test('records its commit and position; an older engine reads the record and a backup with it', async () => {
    const record = JSON.parse(await readFile(path.join(data, '.server-start.json'), 'utf8'));
    const { engine: started } = record;
    assert.deepEqual([started.version, started.commit, started.position], [VERSION, COMMIT, 52]);
    assert.match(started.build, /^[0-9a-f]{12}$/);

    // The engine and server fields as the releases before the commit and the position check them.
    const oldEngine = z.object({ version: z.string(), build: z.string().nullable() });
    const oldServer = z.object({ engine: oldEngine, startedAt: z.string(), image: z.string().nullable() }).nullable();
    const old = z.object({ engine: oldEngine, server: oldServer });
    const read = old.parse({ engine: started, server: record });
    assert.deepEqual(read.server.engine, { version: VERSION, build: started.build });
  });
});

describe('the manifest of a backup', () => {
  const manifestWith = (engine) =>
    JSON.stringify({
      version: 2,
      databases: [],
      madeAt: '2026-01-01T00:00:00.000Z',
      engine,
      server: { engine, startedAt: '2026-01-01T00:00:00.000Z', image: null },
      image: { ref: null, digest: null },
      sites: [],
      discarded: [],
      include: [],
      totals: { files: 0, bytes: 0 },
      list: { size: 0, sha256: 'a'.repeat(64) },
    });

  test('keeps the commit and the position of its engine', () => {
    const engine = { version: VERSION, build: '1a2b3c4d5e6f', commit: COMMIT, position: 52 };
    const manifest = manifestOf(manifestWith(engine));
    assert.deepEqual([manifest.engine, manifest.server.engine], [engine, engine]);
  });

  test('of an older engine has neither, and is read', () => {
    const engine = { version: '0.0.0', build: '1a2b3c4d5e6f' };
    assert.deepEqual(manifestOf(manifestWith(engine)).server.engine, engine);
  });
});
