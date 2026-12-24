// How the production forced command (deploy/frontend-production/frontend-production-deploy.py) runs
// the engine: the relay of the engine's stderr, the request's time budget (its lock wait included),
// and stopping an engine command that ran out of it, in each topology:
// - a plain CLI (a process: its process group is killed);
// - `docker compose … run` (the container is named, then stopped by name);
// - the hosted one: `sudo /usr/local/libexec/foliwake/foliwake-cli-<site>` (deploy/frontend-production/foliwake-cli.sh)
//   behind a fake sudo that clears the environment as sudo's env_reset does; the wrapper names and stops
//   the container itself, for its own site only.
// A fake docker plays the daemon: `compose … run` starts the fake engine as the "container" in its own
// session (killing the client does not stop it, and it shares the client's pipes); stop, kill and
// inspect act by name. It reads its settings from a file beside it, since sudo clears the environment.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { deployScript } from './deploy-scripts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROD = deployScript(ROOT, 'deploy/frontend-production/frontend-production-deploy.py');
const WRAP = deployScript(ROOT, 'deploy/frontend-production/foliwake-cli.sh');
const SCRIPT = PROD.file;
const WRAPPER = WRAP.file;
const NO_PYTHON = spawnSync('python3', ['--version']).status !== 0 && 'python3 is not available';
const SR = (c) => `sr_${c.repeat(32)}`;
const CD = (c) => `cd_${c.repeat(64)}`;

// The fake engine: answers `scenario[<command words>]` in order (FAKE_LOG, FAKE_SCENARIO).
const ENGINE = `
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n');
const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, 'utf8'));
const key = args.slice(0, 2).join(' ');
const answer = (scenario[key] ?? []).shift() ?? { exit: 1, json: { state: 'failed', message: 'unexpected ' + key } };
writeFileSync(process.env.FAKE_SCENARIO, JSON.stringify(scenario));
if (answer.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, answer.sleepMs);
// A descendant that keeps the engine's pipes open after the engine itself answered and exited.
if (answer.lingerMs) {
  const linger = ['-e', 'setTimeout(() => {}, ' + answer.lingerMs + ')'];
  spawn(process.execPath, linger, { detached: true, stdio: 'inherit' }).unref();
}
// What a release would leave behind: written only by an engine that was not stopped.
if (answer.publishMarker) writeFileSync(answer.publishMarker, 'published');
if (answer.stderrBase64) process.stderr.write(Buffer.from(answer.stderrBase64, 'base64'));
for (const line of answer.stderr ?? []) process.stderr.write(line + '\\n');
// Much more than a pipe holds: the forced command must keep reading it, or this write never ends.
if (answer.stderrBytes) process.stderr.write(Buffer.alloc(answer.stderrBytes, 'x\\n'));
process.stdout.write(JSON.stringify(answer.json));
process.exit(answer.exit ?? 0);
`;

// The fake docker. config.json beside it: { log, mode, engine, engineEnv }; mode 'ok', 'stubborn' (stop
// and kill do nothing), 'daemon-down' (every command but compose fails) or 'slow-inspect' (inspect
// answers after 20 s).
const DOCKER = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = JSON.parse(readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const args = process.argv.slice(2);
appendFileSync(config.log, JSON.stringify(args) + '\\n');
const pidFile = (name) => path.join(__dirname, 'state', name + '.pid');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const fail = (message) => {
  process.stderr.write(message + '\\n');
  process.exit(1);
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (args[0] === 'compose') {
  writeFileSync(config.log + '.cwd', process.cwd());
  const run = args.indexOf('run');
  const name = args[run + 1] === '--name' ? args[run + 2] : null;
  const engineArgs = [config.engine, ...args.slice(args.indexOf('cli') + 1)];
  const env = { ...process.env, ...config.engineEnv };
  const engine = spawn(process.execPath, engineArgs, { detached: true, stdio: 'inherit', env });
  if (name) writeFileSync(pidFile(name), String(engine.pid));
  engine.on('exit', (code) => {
    if (name) rmSync(pidFile(name), { force: true });
    process.exit(code ?? 1);
  });
} else {
  if (config.mode === 'daemon-down') {
    fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
  }
  if (args[0] === 'inspect' && config.mode === 'slow-inspect') sleep(20000);
  const name = args.at(-1);
  if (!existsSync(pidFile(name))) fail('Error: No such object: ' + name);
  const pid = Number(readFileSync(pidFile(name), 'utf8'));
  if (args[0] === 'inspect') process.stdout.write(alive(pid) ? 'true\\n' : 'false\\n');
  else if (config.mode !== 'stubborn' && alive(pid)) {
    process.kill(pid, args[0] === 'stop' ? 'SIGTERM' : 'SIGKILL');
    for (let i = 0; i < 250 && alive(pid); i++) sleep(20);
  }
}
`;

// Like sudo with env_reset: the target runs with a fixed minimal environment, nothing of the caller's.
const SUDO = `#!/bin/sh
exec /usr/bin/env -i PATH=/usr/bin:/bin "$@"
`;

let dir;
let remote;
let checkout;
let shim;
let project;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const unique = () => Math.random().toString(16).slice(2);

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-forced-engine-'));
  remote = path.join(dir, 'remote.git');
  checkout = path.join(dir, 'frontend');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  const seed = path.join(dir, 'seed');
  git(dir, 'init', '-q', '-b', 'main', seed);
  const identity = [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']];
  for (const [key, value] of identity) git(seed, 'config', key, value);
  writeFileSync(path.join(seed, 'a.txt'), 'main\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'main');
  git(seed, 'push', '-q', remote, 'main');
  git(dir, 'clone', '-q', remote, checkout);
  writeFileSync(path.join(dir, 'engine.mjs'), ENGINE);
  shim = path.join(dir, 'bin');
  project = path.join(dir, 'project');
  mkdirSync(path.join(shim, 'state'), { recursive: true });
  mkdirSync(project);
  writeFileSync(path.join(shim, 'docker'), DOCKER, { mode: 0o755 });
  writeFileSync(path.join(shim, 'sudo'), SUDO, { mode: 0o755 });
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** The wrapper template installed for `site`, its docker the fake one and its project folder a temporary one. */
function installWrapper(site = 'ultra') {
  const installed = path.join(shim, `foliwake-cli-${site}`);
  const text = readFileSync(WRAPPER, 'utf8')
    .replace(/^DOCKER=.*$/m, `DOCKER=${path.join(shim, 'docker')}`)
    .replace(/^PROJECT=.*$/m, `PROJECT=${project}`);
  writeFileSync(installed, text, { mode: 0o755 });
  return installed;
}

const COMPOSE = () => ['docker', 'compose', '--project-directory', project, '-f', `${project}/compose.yaml`, 'run', '--rm', '-T', 'cli'];

const released = (fields = {}) => ({
  json: {
    result: 'released',
    mode: 'auto',
    revision: 'x',
    codeRelease: CD('c'),
    previewRelease: SR('2'),
    expect: `${SR('2')}@${CD('c')}`,
    siteRelease: SR('3'),
    previousSiteRelease: SR('1'),
    code: null,
    reason: null,
    gates: [],
    rebuild: null,
    release: { state: 'committed', siteRelease: SR('3'), generation: 6, delivery: { state: 'done', reason: null } },
    at: '2026-11-12T10:00:00.000Z',
  },
  ...fields,
});

/**
 * Runs the forced command with a deploy request whose `code deploy` answers `answer`.
 * `cli`: FOLIWAKE_DEPLOY_CLI (default: the fake engine itself); `budget`: FOLIWAKE_DEPLOY_BUDGET_DEPLOY;
 * `docker`: the fake docker's mode; `closeStderr`: nobody reads the command's stderr (the ssh client left).
 */
function deploy(answer, { cli = null, budget = 60, docker = 'ok', closeStderr = false, env = {} } = {}) {
  const engineEnv = {
    FAKE_LOG: path.join(dir, `engine-${unique()}.jsonl`),
    FAKE_SCENARIO: path.join(dir, `scenario-${unique()}.json`),
  };
  const dockerLog = path.join(dir, `docker-${unique()}.jsonl`);
  writeFileSync(engineEnv.FAKE_LOG, '');
  writeFileSync(engineEnv.FAKE_SCENARIO, JSON.stringify({ 'code deploy': [answer] }));
  writeFileSync(dockerLog, '');
  const config = { log: dockerLog, mode: docker, engine: path.join(dir, 'engine.mjs'), engineEnv };
  writeFileSync(path.join(shim, 'config.json'), JSON.stringify(config));
  const child = spawn('python3', ['-I', SCRIPT], {
    env: {
      PATH: `${shim}:${process.env.PATH}`,
      FOLIWAKE_DEPLOY_SITE: 'ultra',
      FOLIWAKE_DEPLOY_FRONTEND: checkout,
      FOLIWAKE_DEPLOY_RECORDS: path.join(dir, `records-${unique()}`),
      FOLIWAKE_DEPLOY_CLI: JSON.stringify(cli ?? [process.execPath, path.join(dir, 'engine.mjs')]),
      FOLIWAKE_DEPLOY_BUDGET_DEPLOY: String(budget),
      ...engineEnv,
      ...env,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  if (closeStderr) child.stderr.destroy();
  else child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdin.end(JSON.stringify({ action: 'deploy', revision: git(remote, 'rev-parse', 'main'), sequence: 7, site: 'ultra' }));
  const started = Date.now();
  return new Promise((resolve) => child.on('close', (status) => {
    const dockerCalls = readFileSync(dockerLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const record = stdout ? JSON.parse(stdout) : null;
    resolve({ status, stdout, stderr, record, dockerCalls, ms: Date.now() - started });
  }));
}

const marker = () => path.join(dir, `published-${unique()}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const NAME = /^foliwake-deploy-ultra-\d+-[0-9a-f]{8}$/;

describe('the engine\'s stderr', { skip: NO_PYTHON || PROD.skip }, () => {
  test('bytes that are not UTF-8 are passed on as replacement characters; the deploy is unaffected', { timeout: 30_000 }, async () => {
    const bad = Buffer.concat([Buffer.from('before '), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from(' after\n')]);
    const res = await deploy(released({ stderrBase64: bad.toString('base64'), stderr: ['next line'] }));
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(res.record.result, 'released');
    assert.match(res.stderr, /^before �+ after\nnext line\n$/);
  });

  test('when nobody reads the command\'s stderr any more, the engine\'s is still drained and the command answers', { timeout: 30_000 }, async () => {
    const res = await deploy(released({ stderrBytes: 4 * 1024 * 1024 }), { closeStderr: true });
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.record.result, 'released');
  });
});

describe('the request\'s budget', { skip: NO_PYTHON || PROD.skip }, () => {
  test('a plain CLI past the budget is killed with its process group; the deploy is failed', { timeout: 30_000 }, async () => {
    const published = marker();
    const res = await deploy(released({ sleepMs: 8000, publishMarker: published }), { budget: 4 });
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.record.result, 'failed');
    assert.match(res.record.message, /did not answer within this request's budget \(4 s\) and was stopped;/);
    assert.ok(res.ms < 8000, `answered in ${res.ms} ms`);
    await sleep(8000);
    assert.equal(existsSync(published), false, 'the killed engine never got to publish');
  });

  test('a descendant that keeps the pipes open after the engine answered does not hold the answer past the budget', { timeout: 30_000 }, async () => {
    const res = await deploy(released({ lingerMs: 20000 }), { budget: 8 });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(res.record.result, 'released', 'what the engine wrote before it exited is its answer');
    assert.ok(res.ms < 9000, `answered within the budget: ${res.ms} ms`);
  });

  test('the wait for another run\'s request lock counts against the budget; past it nothing is started', { timeout: 30_000 }, async () => {
    const holder = spawn('python3', ['-c', [
      'import fcntl, sys, time',
      `lock = open(${JSON.stringify(path.join(checkout, '.git', 'foliwake-deploy.lock'))}, 'w')`,
      'fcntl.flock(lock, fcntl.LOCK_EX)',
      'print("held", flush=True)',
      'time.sleep(20)',
    ].join('\n')]);
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    try {
      const res = await deploy(released(), { budget: 4 });
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.record.message, /held the lock for this request's whole budget \(4 s\); nothing was started/);
      assert.ok(res.ms < 6000, `answered in ${res.ms} ms`);
    } finally {
      holder.kill();
    }
  });
});

describe('docker compose run', { skip: NO_PYTHON || PROD.skip }, () => {
  test('within the budget the container is named and the deploy answers as before', { timeout: 30_000 }, async () => {
    const res = await deploy(released(), { cli: COMPOSE() });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const [run] = res.dockerCalls;
    assert.deepEqual(run.slice(0, 6), ['compose', '--project-directory', project, '-f', `${project}/compose.yaml`, 'run']);
    assert.equal(run[6], '--name');
    assert.match(run[7], NAME);
    assert.deepEqual(run.slice(8, 13), ['--rm', '-T', 'cli', 'code', 'deploy']);
  });

  test('past the budget the container is stopped by name and confirmed gone before the answer; it never publishes', { timeout: 40_000 }, async () => {
    const published = marker();
    const res = await deploy(released({ sleepMs: 12000, publishMarker: published }), { cli: COMPOSE(), budget: 10 });
    assert.equal(res.status, 1, res.stdout);
    const name = res.dockerCalls[0][7];
    assert.match(res.record.message, new RegExp(`was stopped \\(container ${name}\\)`));
    const after = res.dockerCalls.slice(1);
    assert.deepEqual(after.map((call) => call[0]), ['stop', 'kill', 'inspect']);
    assert.ok(after.every((call) => call.at(-1) === name), 'only its own container');
    assert.ok(res.ms < 11_000, `answered within the budget: ${res.ms} ms`);
    await sleep(6000);
    assert.equal(existsSync(published), false, 'the stopped engine never got to publish');
  });

  test('a container that ignores stop and kill is reported as possibly still running', { timeout: 40_000 }, async () => {
    const res = await deploy(released({ sleepMs: 12000 }), { cli: COMPOSE(), budget: 10, docker: 'stubborn' });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.record.message, /could NOT be confirmed stopped \(container foliwake-deploy-ultra-/);
    assert.deepEqual(res.dockerCalls.slice(1).map((call) => call[0]), ['stop', 'kill', 'inspect']);
  });

  test('an inspection that hangs does not use up the cleanup: stop and kill run, and nothing is reported stopped', { timeout: 40_000 }, async () => {
    const published = marker();
    const res = await deploy(released({ sleepMs: 12000, publishMarker: published }), { cli: COMPOSE(), budget: 10, docker: 'slow-inspect' });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.record.message, /could NOT be confirmed stopped/);
    assert.deepEqual(res.dockerCalls.slice(1).map((call) => call[0]), ['stop', 'kill', 'inspect']);
    assert.ok(res.ms < 11_000, `answered within the budget: ${res.ms} ms`);
    await sleep(6000);
    assert.equal(existsSync(published), false, 'stop and kill still stopped the engine');
  });
});

describe('the hosted wrapper behind sudo', { skip: NO_PYTHON || PROD.skip || WRAP.skip }, () => {
  const hosted = () => ['sudo', installWrapper()];

  test('within the budget the wrapper names the container; the engine answers through sudo', { timeout: 30_000 }, async () => {
    const res = await deploy(released(), { cli: hosted() });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const [run] = res.dockerCalls;
    assert.deepEqual(run.slice(5, 7), ['run', '--name']);
    assert.match(run[7], NAME);
    const engineArgs = ['code', 'deploy', '--rev', git(remote, 'rev-parse', 'main'), '--sequence', '7', '--site', 'ultra', '--json'];
    assert.deepEqual(run.slice(8), ['--rm', '-T', 'cli', ...engineArgs]);
  });

  test('past the budget the wrapper stops the container by name, confirmed; it never publishes', { timeout: 40_000 }, async () => {
    const published = marker();
    const res = await deploy(released({ sleepMs: 12000, publishMarker: published }), { cli: hosted(), budget: 10 });
    assert.equal(res.status, 1, res.stdout);
    const name = res.dockerCalls[0][7];
    assert.match(res.record.message, new RegExp(`was stopped \\(container ${name}\\)`));
    assert.deepEqual(res.dockerCalls.slice(1), [
      ['stop', '-t', '10', name],
      ['kill', name],
      ['inspect', '--format', '{{.State.Running}}', name],
    ]);
    await sleep(6000);
    assert.equal(existsSync(published), false, 'the stopped engine never got to publish');
  });

  test('when docker cannot say (the daemon is down), stop and kill are still tried and nothing is reported stopped', { timeout: 40_000 }, async () => {
    const res = await deploy(released({ sleepMs: 12000 }), { cli: hosted(), budget: 10, docker: 'daemon-down' });
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.record.message, /could NOT be confirmed stopped/);
    assert.deepEqual(res.dockerCalls.slice(1).map((call) => call[0]), ['stop', 'kill', 'inspect']);
  });

  test('a refusal of the wrapper reaches the record with its reason', { timeout: 30_000 }, async () => {
    const res = await deploy(released(), { cli: ['sudo', installWrapper('gadget')] });
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.record.result, 'failed');
    assert.match(res.record.message, /--container-name: foliwake-deploy-gadget-<pid>-<8 hex> is required/);
    assert.deepEqual(res.dockerCalls, []);
  });
});

describe('the wrapper (foliwake-cli.sh)', { skip: WRAP.skip }, () => {
  const own = `foliwake-deploy-ultra-${process.pid}-0123abcd`;
  /** The wrapper run directly (no sudo) with an empty environment; the fake docker in `mode`. */
  const call = (wrapper, args, mode = 'ok') => {
    const log = path.join(dir, `docker-${unique()}.jsonl`);
    writeFileSync(log, '');
    const config = { log, mode, engine: path.join(dir, 'engine.mjs'), engineEnv: {} };
    writeFileSync(path.join(shim, 'config.json'), JSON.stringify(config));
    const done = spawnSync(wrapper, args, { encoding: 'utf8', env: {} });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const cwd = existsSync(`${log}.cwd`) ? readFileSync(`${log}.cwd`, 'utf8') : null;
    return { ...done, calls, cwd };
  };

  test('it refuses, as JSON on stdout with exit 64, anything but an allowed command for its own site', () => {
    const wrapper = installWrapper();
    const NOT_ALLOWED = 'engine command not allowed for deploy keys';
    const NAME_REQUIRED = '--container-name: foliwake-deploy-ultra-<pid>-<8 hex> is required';
    const OWN_ONLY = "container: a container name of this site's forced commands is required";
    const otherSite = 'foliwake-deploy-gadget-1-0123abcd';
    const refused = [
      [['migration', 'commit', '--site', 'ultra'], NOT_ALLOWED],
      [['code', 'prepare', '--site', 'ultra'], NOT_ALLOWED],
      [['site', 'status'], '--site ultra is required'],
      [['site', 'status', '--site=ultra'], 'use --site ultra'],
      [['site', 'status', '--site', 'gadget'], 'site not allowed'],
      [['--container-name', own, 'site', 'status', '--site', 'gadget'], 'site not allowed'],
      [['--container-name', otherSite, 'code', 'deploy', '--site', 'ultra'], NAME_REQUIRED],
      [['--container-name', 'ultra-db', 'code', 'deploy', '--site', 'ultra'], NAME_REQUIRED],
      [['container', 'stop', otherSite], OWN_ONLY],
      [['container', 'stop', 'postgres'], OWN_ONLY],
      [['container', 'stop', `${own}0`], OWN_ONLY],
      [['container', 'stop', own, 'extra'], OWN_ONLY],
      [['container', 'rm', own], 'container: stop, kill or inspect'],
    ];
    for (const [args, message] of refused) {
      const done = call(wrapper, args);
      assert.equal(done.status, 64, `${args.join(' ')}: ${done.stdout}${done.stderr}`);
      assert.deepEqual(JSON.parse(done.stdout), { state: 'refused', message }, args.join(' '));
      assert.deepEqual(done.calls, [], `${args.join(' ')}: docker was not called`);
    }
  });

  test('an installation name that is not foliwake-cli-<site> refuses everything', () => {
    const misnamed = path.join(shim, 'foliwake-cli-Bad_Site');
    writeFileSync(misnamed, readFileSync(WRAPPER, 'utf8'), { mode: 0o755 });
    const done = call(misnamed, ['site', 'status', '--site', 'Bad_Site']);
    assert.equal(done.status, 64);
    assert.deepEqual(JSON.parse(done.stdout), { state: 'refused', message: 'install this file as foliwake-cli-<site>' });
  });

  test('an allowed command runs in the project folder with exactly the arguments it was given', () => {
    const done = call(installWrapper(), ['site', 'status', '--site', 'ultra', '--json']);
    const compose = ['compose', '--project-directory', project, '-f', `${project}/compose.yaml`];
    assert.deepEqual(done.calls, [[...compose, 'run', '--rm', '-T', 'cli', 'site', 'status', '--site', 'ultra', '--json']]);
    assert.equal(realpathSync(done.cwd), realpathSync(project), 'docker runs in the project folder');
  });

  test('container inspect tells a missing container from a docker that cannot say', () => {
    const wrapper = installWrapper();
    const missing = call(wrapper, ['container', 'inspect', own]);
    assert.deepEqual([missing.status, JSON.parse(missing.stdout)], [0, { container: 'missing' }]);
    const unknown = call(wrapper, ['container', 'inspect', own], 'daemon-down');
    assert.deepEqual([unknown.status, JSON.parse(unknown.stdout)], [70, { container: 'unknown' }]);
  });
});
