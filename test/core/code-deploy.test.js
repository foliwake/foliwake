// `code.deploy` (src/core/code/deploy.ts): the production deploy in one operation. Who may call it,
// the automatic checks before a release, and, through the real CLI, engine and local SeaweedFS:
// `auto` releases exactly its own prepare, `manual` leaves it waiting, a refused release leaves it
// waiting with the reason, and `site status` shows the mode and the last deploy. The deploy is a
// `code.deploy` operation while it runs: its row has its steps and stage, its progress goes to stderr
// (JSON events with --json) and stdout stays one JSON answer.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { DatabaseSync } from 'node:sqlite';

import { createS3Store } from '../../dist/store/index.js';
import { deployGates } from '../../dist/core/code/deploy.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { configureLogging } from '../../dist/observability/logging.js';
import { withFileLock } from '../../dist/shared/file-lock.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { EDITOR_FILES, writeEditorFiles } from '../publish/editor-fixture.js';
import { commitCode, git } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { asRole, coreErrorOf, fakeRuntime, memberOf } from './helpers.js';

const SR = (c) => `sr_${c.repeat(32)}`;
const CD = (c) => `cd_${c.repeat(64)}`;
const SHA = 'a'.repeat(40);
const CLI = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../src/cli/foliwake.js');

function runtimeWith(mode) {
  const { runtime, calls } = fakeRuntime({ org: 'acme' });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-deploy-auth-'));
  const dbPath = path.join(stateDir, 'publisher.sqlite');
  return { calls, dbPath, runtime: { ...runtime, siteSettings: async () => ({ id: 'acme', codeRelease: mode, missingCredentials: [], stateDir, dbPath }) } };
}

test('code.deploy: another organisation gets FORBIDDEN, no grant UNAUTHORIZED, an author ROLE_FORBIDS', async () => {
  const { runtime } = runtimeWith('auto');
  const call = (grant) => createCaller(runtime, { grant }).code.deploy({ site: 'acme', rev: SHA });
  assert.equal((await coreErrorOf(call(memberOf('other-org')))).coreError.code, 'FORBIDDEN');
  assert.equal((await coreErrorOf(call(null))).coreError.code, 'UNAUTHORIZED');
  assert.equal((await coreErrorOf(call(asRole('acme', 'author')))).coreError.code, 'ROLE_FORBIDS');
});

test('code.deploy of an auto site needs the right to release code (a developer without live access is refused before anything is opened)', async () => {
  const auto = runtimeWith('auto');
  assert.equal((await coreErrorOf(createCaller(auto.runtime, { grant: asRole('acme', 'developer') }).code.deploy({ site: 'acme', rev: SHA }))).coreError.code, 'ROLE_FORBIDS');
  assert.equal(auto.calls.opened, 0);
  // The refused deploy is a finished operation: failed with the refusal, no step ran.
  const table = await openOperationTable(auto.dbPath);
  try {
    const [row] = table.list('acme', 10);
    assert.deepEqual([row.operation.kind, row.operation.state, row.operation.error.code], ['code.deploy', 'failed', 'ROLE_FORBIDS']);
    assert.deepEqual(row.operation.steps.map((step) => step.state), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
    assert.match(row.operation.id, /^co_[0-9a-f]{32}$/);
  } finally {
    table.close();
  }
});

test('code.deploy input: a full SHA and a positive sequence, nothing else', async () => {
  const core = createCaller(runtimeWith('auto').runtime, { grant: { principal: 'operator:cli', installation: true, memberships: [] } });
  for (const input of [{ site: 'acme', rev: 'main' }, { site: 'acme', rev: SHA, sequence: 0 }, { site: 'acme', rev: SHA, expect: SR('a') }, { site: 'acme' }]) {
    assert.equal((await coreErrorOf(core.code.deploy(input))).coreError.code, 'INVALID_INPUT', JSON.stringify(input));
  }
});

describe('deployGates', () => {
  const input = { rev: SHA, codeRelease: CD('c'), previewRelease: SR('2') };
  const preview = { site_release: SR('2'), code_release: CD('c'), preview_update: 'migration', source_revision: `git:${SHA}` };
  const review = { preview: SR('2'), codeRelease: CD('c'), migration: true, sourceRevision: `git:${SHA}`, liveSiteRelease: SR('1'), preparedOn: SR('1'), pages: 3, notBuilt: [], added: [], problems: [], contract: null, dataRefreshed: [], picturesChanged: [] };
  const failing = (gates) => gates.filter((g) => !g.ok).map((g) => g.gate);
  const scrub = (text) => text;

  test('every check passes for the deploy\'s own complete rebuild', () => {
    assert.deepEqual(failing(deployGates(input, preview, review, scrub)), []);
  });

  test('each problem fails its own check', () => {
    assert.deepEqual(failing(deployGates(input, { ...preview, site_release: SR('9') }, review, scrub)), ['prepared']);
    assert.deepEqual(failing(deployGates(input, null, review, scrub)), ['prepared']);
    assert.deepEqual(failing(deployGates(input, { ...preview, source_revision: `git:${'b'.repeat(40)}` }, review, scrub)), ['prepared']);
    assert.deepEqual(failing(deployGates(input, preview, { ...review, notBuilt: ['help'] }, scrub)), ['pages']);
    assert.deepEqual(failing(deployGates(input, preview, { ...review, added: ['draft'] }, scrub)), ['pages']);
    const problems = deployGates(input, preview, { ...review, problems: [{ page: 'lesson-1', problems: ['BLOCK_UNKNOWN'] }] }, scrub);
    assert.deepEqual(failing(problems), ['problems']);
    assert.match(problems.find((g) => g.gate === 'problems').detail, /lesson-1 \(BLOCK_UNKNOWN\)/);
    assert.deepEqual(failing(deployGates(input, preview, { ...review, contract: 'BLOCKS_UNDECLARED: x' }, scrub)), ['contract']);
    assert.deepEqual(failing(deployGates(input, preview, { ...review, liveSiteRelease: SR('3') }, scrub)), ['live']);
    const refreshed = deployGates(input, preview, { ...review, dataRefreshed: [{ collection: 'events', pages: ['history'] }] }, scrub);
    assert.deepEqual(failing(refreshed), ['data']);
    assert.match(refreshed.find((g) => g.gate === 'data').detail, /"events" \(history\)/);
    const pictures = deployGates(input, preview, { ...review, picturesChanged: ['signs'] }, scrub);
    assert.deepEqual(failing(pictures), ['data']);
    assert.match(pictures.find((g) => g.gate === 'data').detail, /other pictures of the media catalog.*signs/);
  });
});

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;

describe('code deploy through the CLI (SeaweedFS)', { skip }, () => {
  let project;
  const env = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20' };
  const run = (...args) => {
    const done = spawnSync(process.execPath, [CLI, ...args, '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env });
    return { status: done.status, json: JSON.parse(done.stdout), stdout: done.stdout, stderr: done.stderr };
  };
  /** The progress events of a run's stderr (every stderr line is a JSON log record). */
  const progressOf = (stderr) => stderr.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((record) => record.logger === 'foliwake.progress');
  const status = () => run('site', 'status').json;
  const newCode = (marker) => {
    const codeRoot = project.site('a').codeRoot;
    execFileSync('sh', ['-c', 'printf "\\n/* %s */\\n" "$1" >> "$2"', 'sh', marker, path.join(codeRoot, 'styles', 'styles.css')]);
    return commitCode(codeRoot, marker);
  };
  const setMode = async (mode) => {
    const raw = JSON.parse(await readFile(project.file, 'utf8'));
    raw.sites[0].codeRelease = mode;
    await writeFile(project.file, JSON.stringify(raw, null, 2));
  };

  before(async () => {
    project = await makeProject({ ids: ['a'] });
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    assert.equal(spawnSync(process.execPath, [CLI, 'publish', 'help', '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env }).status, 0);
  });

  after(async () => {
    if (!project) return;
    await deleteTestBucket(project.site('a').store).catch(() => {});
    await project.cleanup();
  });

  test('auto (the default): every page rebuilt, every check passed, exactly that pair released', async () => {
    const before = status();
    await writeEditorFiles(project.site('a').codeRoot);
    git(project.site('a').codeRoot, 'add', 'editor', 'outside');
    const sha = newCode('auto release');
    const { status: exit, json } = run('code', 'deploy', '--rev', sha, '--sequence', '100');
    assert.equal(exit, 0, JSON.stringify(json));
    assert.equal(json.result, 'released', JSON.stringify(json));
    assert.equal(json.mode, 'auto');
    const store = createS3Store(project.site('a').store);
    for (const [file, bytes] of Object.entries(EDITOR_FILES)) {
      const uploaded = await store.get(`code/${json.codeRelease}/${file}`);
      assert.equal(uploaded.status, 'ok');
      assert.deepEqual(uploaded.body, bytes);
    }
    assert.equal((await store.get(`code/${json.codeRelease}/outside/palette.json`)).status, 'missing');

    assert.ok(json.gates.length === 6 && json.gates.every((g) => g.ok), JSON.stringify(json.gates));
    assert.equal(json.expect, `${json.previewRelease}@${json.codeRelease}`);
    assert.equal(json.previousSiteRelease, before.live.site_release);
    // Where the time went, always measured: every step, the pages built, the store requests and bytes.
    const t = json.timings;
    assert.deepEqual(Object.keys(t.steps).sort(), ['codePrepare', 'liveCheck', 'rebuild', 'release', 'review']);
    assert.ok(t.totalMs > 0 && t.pagesBuilt >= 1 && t.store.requests > 0 && t.concurrency === 16, JSON.stringify(t));
    assert.ok(t.store.notModified > 0, `SeaweedFS answers checks of existing objects without their bytes: ${JSON.stringify(t.store)}`);
    const after = status();
    assert.equal(after.live.site_release, json.siteRelease);
    assert.equal(after.live.code_release, json.codeRelease);
    assert.equal(after.live.source_revision, `git:${sha}`);
    assert.equal(after.codeRollout.pending, null);
    assert.equal(after.codeRollout.mode, 'auto');
    assert.equal(after.codeRollout.lastDeploy.result, 'released');
  });

  test('a refused release (an older deploy than live code) leaves the code waiting with the reason; live unchanged', async () => {
    const before = status();
    const sha = newCode('older run');
    const { status: exit, json } = run('code', 'deploy', '--rev', sha, '--sequence', '50');
    assert.equal(exit, 1, JSON.stringify(json));
    assert.equal(json.result, 'prepared');
    assert.equal(json.code, 'PUBLISH_SUPERSEDED', JSON.stringify(json));
    assert.match(json.reason, /waits in preview; live is unchanged/);
    const after = status();
    assert.equal(after.live.site_release, before.live.site_release);
    assert.equal(after.codeRollout.pending.codeRelease, json.codeRelease);
    assert.equal(after.codeRollout.lastDeploy.result, 'prepared');
    assert.equal(after.codeRollout.lastDeploy.code, 'PUBLISH_SUPERSEDED');
  });

  test('manual: prepared and waiting for Release; nothing goes live', async () => {
    await setMode('manual');
    const before = status();
    const sha = newCode('manual release');
    const { status: exit, json } = run('code', 'deploy', '--rev', sha, '--sequence', '200');
    assert.equal(exit, 0, JSON.stringify(json));
    assert.equal(json.result, 'prepared');
    assert.equal(json.mode, 'manual');
    assert.deepEqual(json.gates, []);
    assert.equal(json.release, null);
    const after = status();
    assert.equal(after.live.site_release, before.live.site_release);
    assert.equal(after.codeRollout.mode, 'manual');
    assert.equal(after.codeRollout.pending.codeRelease, json.codeRelease);
    // Release by hand with the expect it printed.
    const released = run('migration', 'commit', '--expect', json.expect, '--sequence', '200');
    assert.equal(released.status, 0, JSON.stringify(released.json));
    assert.equal(status().live.code_release, json.codeRelease);
  });

  // In this process, through core with an account's grant: the mode the deploy acts on is the one it
  // read under its lock, and release is authorized on that read and again right before the commit.
  async function deployAs(grant, { onSettingsCall = () => {}, rev, sequence }) {
    const base = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    let calls = 0;
    const runtime = { ...base, siteSettings: async (id) => {
      calls += 1;
      const settings = await base.siteSettings(id);
      return { ...settings, ...onSettingsCall(calls) };
    } };
    try {
      return await createCaller(runtime, { grant }).code.deploy({ site: 'a', rev, sequence });
    } finally {
      await closeCore(base);
    }
  }

  test('a switch to auto after the deploy read its mode does not let a caller without release rights release', async () => {
    await setMode('manual');
    const before = status();
    const sha = newCode('mode switched during the deploy');
    // Call 1: before the lock; call 2: the read under the lock (manual); later reads say auto.
    const answer = await deployAs(asRole('default', 'developer'), { rev: sha, sequence: 250, onSettingsCall: (n) => (n >= 3 ? { codeRelease: 'auto' } : {}) });
    assert.equal(answer.mode, 'manual');
    assert.equal(answer.result, 'prepared', JSON.stringify(answer));
    assert.equal(answer.release, null);
    assert.equal(status().live.site_release, before.live.site_release, 'live unchanged');
  });

  test('an auto deploy re-authorizes release right before its commit: a grant that lost live access is not released', async () => {
    await setMode('auto');
    const before = status();
    const sha = newCode('grant changed during the deploy');
    const grant = asRole('default', 'developer', { live: true });
    const answer = await deployAs(grant, { rev: sha, sequence: 260, onSettingsCall: (n) => {
      if (n >= 3) grant.memberships[0].live = false; // after the first authorization
      return {};
    } });
    assert.equal(answer.result, 'prepared', JSON.stringify(answer));
    assert.equal(answer.code, 'ROLE_FORBIDS');
    assert.equal(status().live.site_release, before.live.site_release, 'live unchanged');
    assert.equal((await coreErrorOf(deployAs(asRole('default', 'developer'), { rev: sha, sequence: 261 }))).coreError.code, 'ROLE_FORBIDS', 'refused before any work');
  });

  test('re-running a successful deploy (same commit and sequence) is released, idempotent: nothing rebuilt or committed again', async () => {
    await setMode('auto');
    const sha = newCode('deployed twice');
    const first = run('code', 'deploy', '--rev', sha, '--sequence', '270');
    assert.equal(first.json.result, 'released', JSON.stringify(first.json));
    const preview = status().preview.site_release;
    const again = run('code', 'deploy', '--rev', sha, '--sequence', '270');
    assert.equal(again.status, 0, JSON.stringify(again.json));
    assert.equal(again.json.result, 'released');
    assert.equal(again.json.code, 'ALREADY_LIVE');
    assert.equal(again.json.siteRelease, first.json.siteRelease);
    assert.equal(again.json.rebuild, null);
    assert.equal(status().preview.site_release, preview, 'the preview is not rebuilt');
    assert.equal(status().live.site_release, first.json.siteRelease);
  });

  test('a retry after a crash once the release committed is released (the committed pair is the deploy\'s own)', async () => {
    // The commit went through but the deploy never answered: the same pair is live, as Release makes it.
    await setMode('manual');
    const sha = newCode('crash after commit');
    const prepared = run('code', 'deploy', '--rev', sha, '--sequence', '280');
    assert.equal(prepared.json.result, 'prepared');
    assert.equal(run('migration', 'commit', '--expect', prepared.json.expect, '--sequence', '280').status, 0);
    await setMode('auto');
    const retry = run('code', 'deploy', '--rev', sha, '--sequence', '280');
    assert.equal(retry.status, 0, JSON.stringify(retry.json));
    assert.equal(retry.json.result, 'released');
    assert.equal(retry.json.code, 'ALREADY_LIVE');
    assert.equal(retry.json.siteRelease, status().live.site_release);
  });

  test('the same code from another commit is not ALREADY_LIVE: it is prepared, checked and released with its own commit', async () => {
    await setMode('auto');
    const live = status().live;
    // A commit that changes no code file: its code release has the same ID as live's.
    const codeRoot = project.site('a').codeRoot;
    execFileSync('sh', ['-c', 'printf "notes\\n" >> "$1"', 'sh', path.join(codeRoot, 'NOTES.txt')]);
    const sha = commitCode(codeRoot, 'notes only');
    const answer = run('code', 'deploy', '--rev', sha, '--sequence', '290');
    assert.equal(answer.json.codeRelease, live.code_release, 'same code ID');
    assert.notEqual(answer.json.code, 'ALREADY_LIVE', JSON.stringify(answer.json));
    assert.equal(answer.json.result, 'released', JSON.stringify(answer.json));
    assert.ok(answer.json.rebuild, 'rebuilt and checked');
    const after = status().live;
    assert.notEqual(after.site_release, live.site_release);
    assert.equal(after.source_revision, `git:${sha}`);
  });

  test('a lower sequence of the commit that is live is not ALREADY_LIVE: the release is refused as superseded', async () => {
    const live = status().live;
    const sha = live.source_revision.replace(/^git:/, '');
    const answer = run('code', 'deploy', '--rev', sha, '--sequence', '285');
    assert.equal(answer.status, 1, JSON.stringify(answer.json));
    assert.equal(answer.json.result, 'prepared');
    assert.equal(answer.json.code, 'PUBLISH_SUPERSEDED', JSON.stringify(answer.json));
    assert.equal(status().live.site_release, live.site_release, 'live unchanged');
  });

  test('a retry after content was published on top of the deploy\'s release is still ALREADY_LIVE', async () => {
    await setMode('auto');
    const deployedFrom = status().live;
    const sha = deployedFrom.source_revision.replace(/^git:/, '');
    const help = path.join(project.site('a').contentRoot, 'help.md');
    await writeFile(help, `${await readFile(help, 'utf8')}\nPublished after the deploy.\n`);
    const published = spawnSync(process.execPath, [CLI, 'publish', 'help', '--config', project.file, '--site', 'a', '--json'], { encoding: 'utf8', env });
    assert.equal(published.status, 0, published.stdout + published.stderr);
    const live = status().live;
    assert.notEqual(live.site_release, deployedFrom.site_release, 'a content publication is live on top');
    const retry = run('code', 'deploy', '--rev', sha, '--sequence', '290');
    assert.equal(retry.status, 0, JSON.stringify(retry.json));
    assert.equal(retry.json.result, 'released');
    assert.equal(retry.json.code, 'ALREADY_LIVE');
    assert.equal(retry.json.siteRelease, live.site_release);
    assert.equal(status().live.site_release, live.site_release, 'nothing committed again');
  });

  test('the deploy is a code.deploy operation: its steps and pages built on stderr, one JSON on stdout, the row finished with its answer', async () => {
    await setMode('auto');
    const sha = newCode('watched deploy');
    const done = run('code', 'deploy', '--rev', sha, '--sequence', '310');
    assert.equal(done.status, 0, done.stdout + done.stderr);
    assert.equal(JSON.parse(done.stdout).result, 'released', 'stdout is exactly one JSON value: nothing else is written there');
    const events = progressOf(done.stderr);
    const started = events.filter((e) => e.properties.event === 'step' && e.properties.state === 'running').map((e) => e.properties.step);
    assert.deepEqual(started, ['codePrepare', 'liveCheck', 'rebuild', 'review', 'release']);
    assert.ok(events.every((e) => e.properties.operation === done.json.operation && e.properties.site === 'a'), 'each event carries the operation and site');
    const built = events.filter((e) => e.properties.event === 'progress' && e.properties.step === 'rebuild');
    assert.ok(built.length > 0, done.stderr);
    assert.deepEqual([built.at(-1).properties.done, built.at(-1).properties.total, built.at(-1).properties.unit], [done.json.timings.pagesBuilt, done.json.timings.pagesBuilt, 'pages']);
    assert.match(built.at(-1).message, /^\[code deploy\] rebuild: \d+ of \d+ pages, \d+ store requests$/);
    const ended = events.filter((e) => e.properties.event === 'step' && e.properties.state === 'succeeded');
    assert.ok(ended.every((e) => typeof e.properties.requests === 'number'), 'each step says its store requests');
    // The row: `operation get` and `operation list`, like every long operation.
    const operation = run('operation', 'get', done.json.operation).json;
    assert.deepEqual([operation.kind, operation.state], ['code.deploy', 'succeeded']);
    assert.deepEqual(operation.steps.map((step) => [step.name, step.state]), [['codePrepare', 'succeeded'], ['liveCheck', 'succeeded'], ['rebuild', 'succeeded'], ['review', 'succeeded'], ['release', 'succeeded']]);
    assert.equal(operation.result.siteRelease, done.json.siteRelease);
    assert.deepEqual(operation.result.timings.steps, done.json.timings.steps);
    assert.ok(run('operation', 'list').json.operations.some((candidate) => candidate.id === done.json.operation));
  });

  test('while it runs the row is running with its steps and stage', async () => {
    await setMode('auto');
    const sha = newCode('row while running');
    const { dbPath } = await createCliRuntime({ configFile: project.file, contentFolder: null, debug: false }).siteSettings('a');
    const seen = [];
    // Read the row (another connection) at the moment the rebuild starts and when it has built every page.
    configureLogging({ format: 'json', write: (line) => {
      const record = JSON.parse(line);
      if (record.logger !== 'foliwake.progress' || !['step', 'progress'].includes(record.properties.event) || record.properties.step !== 'rebuild') return;
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT state, stage, steps FROM core_operations WHERE kind = 'code.deploy' ORDER BY started_at DESC, rowid DESC LIMIT 1").get();
        seen.push({ event: record.properties.event, state: row.state, stage: row.stage, steps: JSON.parse(row.steps).map((step) => step.state) });
      } finally {
        db.close();
      }
    } });
    try {
      const answer = await deployAs(asRole('default', 'admin'), { rev: sha, sequence: 320 });
      assert.equal(answer.result, 'released', JSON.stringify(answer));
    } finally {
      configureLogging();
    }
    assert.deepEqual(seen[0], { event: 'step', state: 'running', stage: 'rebuild', steps: ['succeeded', 'succeeded', 'running', 'pending', 'pending'] });
    const last = seen.filter((s) => s.event === 'progress').at(-1);
    assert.match(last.stage, /^rebuild: (\d+) of \1 pages$/);
    assert.equal(last.state, 'running');
  });

  test('a deploy that waits for another deploy\'s lock says so on stderr and in its row, then runs', async () => {
    await setMode('auto');
    const live = status().live;
    const sha = live.source_revision.replace(/^git:/, '');
    const { stateDir } = await createCliRuntime({ configFile: project.file, contentFolder: null, debug: false }).siteSettings('a');
    let free;
    let stderr = '';
    let stdout = '';
    const holder = withFileLock(path.join(stateDir, 'code-deploy.lock'), () => new Promise((resolve) => (free = resolve)));
    const child = spawn(process.execPath, [CLI, 'code', 'deploy', '--rev', sha, '--sequence', '320', '--config', project.file, '--site', 'a', '--json'], { env });
    child.stdout.on('data', (chunk) => (stdout += chunk));
    const waiting = new Promise((resolve) => child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.includes('waiting for another deploy')) resolve();
    }));
    await waiting;
    const operations = run('operation', 'list').json.operations;
    assert.equal(operations[0].kind, 'code.deploy');
    assert.deepEqual([operations[0].state, operations[0].stage], ['running', 'waiting for another deploy of this site (up to 10 min)']);
    free();
    await holder;
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exit, 0, stdout + stderr);
    assert.equal(JSON.parse(stdout).code, 'ALREADY_LIVE');
    const wait = progressOf(stderr).find((e) => e.properties.event === 'wait');
    assert.deepEqual([wait.message, wait.properties.limitMs], ['[code deploy] waiting for another deploy of this site (up to 10 min)', 600000]);
  });

  test('a deploy whose row recovery took while it waited for the lock stops before any step: nothing prepared or released', async () => {
    await setMode('auto');
    const before = status();
    const sha = newCode('claim lost while waiting');
    const settings = await createCliRuntime({ configFile: project.file, contentFolder: null, debug: false }).siteSettings('a');
    let free;
    let stderr = '';
    let stdout = '';
    const holder = withFileLock(path.join(settings.stateDir, 'code-deploy.lock'), () => new Promise((resolve) => (free = resolve)));
    const child = spawn(process.execPath, [CLI, 'code', 'deploy', '--rev', sha, '--sequence', '330', '--config', project.file, '--site', 'a', '--json'], { env });
    child.stdout.on('data', (chunk) => (stdout += chunk));
    await new Promise((resolve) => child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.includes('waiting for another deploy')) resolve();
    }));
    // As recovery does with a row whose lease ran out (the deploy's process stalled): take the claim, settle the row.
    const table = await openOperationTable(settings.dbPath);
    try {
      const row = table.list('a', 1)[0];
      assert.equal(row.operation.kind, 'code.deploy');
      const generation = table.takeOver(row, { ownerGone: true, nowMs: Date.now() }, { host: 'recovery', pid: 1, start: null }, Date.now() + 30_000);
      assert.ok(table.finish(row.operation.id, generation, { state: 'failed', error: { code: 'DEPLOY_INTERRUPTED', category: 'internal', retryable: true, message: 'stopped' } }, new Date()));
    } finally {
      table.close();
    }
    free();
    await holder;
    const exit = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(exit, 1, stdout + stderr);
    assert.equal(JSON.parse(stdout).error.code, 'DEPLOY_CLAIM_LOST');
    assert.ok(!stderr.includes('codePrepare: started'), 'no step started');
    const after = status();
    assert.equal(after.live.site_release, before.live.site_release, 'live unchanged');
    assert.equal(after.preview.site_release, before.preview.site_release, 'preview unchanged');
  });

  test('a commit that does not exist fails before anything is in preview', async () => {
    await setMode('auto');
    const before = status();
    const { status: exit, json } = run('code', 'deploy', '--rev', 'f'.repeat(40), '--sequence', '300');
    assert.equal(exit, 1);
    assert.equal(json.result, 'failed');
    assert.equal(json.previewRelease, null);
    assert.equal(status().preview.site_release, before.preview.site_release);
  });
});
