// Server-side forced commands of the hosted frontend deployment:
//   deploy/branch-previews/branch-preview-deploy.py      (branch-preview key)
//   deploy/frontend-production/frontend-production-deploy.py (production key)
// A fake engine CLI records every invocation and answers from a scenario, so
// these tests check exactly which engine commands each key can reach, the
// tip-of-branch checks, the sequence passing, the refresh/recovery flow and
// the deployment record. Real git (a local bare remote and a checkout).
// The engine side of each command is tested in test/branches/ordering.test.js,
// test/publish/deploy-ordering.test.js and the local end-to-end demo
// (test/acceptance/hosted-frontend-deploy.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { deployScript } from './deploy-scripts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BRANCH_SCRIPT = path.join(ROOT, 'deploy/branch-previews/branch-preview-deploy.py');
const PROD = deployScript(ROOT, 'deploy/frontend-production/frontend-production-deploy.py');
const PROD_SCRIPT = PROD.file;
const CD = (c) => `cd_${c.repeat(64)}`;
// A core operation as `--json` prints it: the engine's outcome in `result`, a failure also in `error`.
const op = (kind, result) => ({ id: `co_${'2'.repeat(32)}`, kind, state: result.state === 'failed' ? 'failed' : 'succeeded', result, ...(result.state === 'failed' ? { error: { code: result.code, message: result.message ?? 'refused', category: 'conflict', retryable: false } } : {}) });
// The CI-side reader of a forced command's answer (job summary and step outputs). New projects deploy with a CI
// key (create-foliwake's workflows), so the script is kept here, next to the test of the answers it reads.
const REPORT_SCRIPT = path.join(ROOT, 'test/deploy/fixtures/foliwake-report.py');
const NO_PYTHON = spawnSync('python3', ['--version']).status !== 0 && 'python3 is not available';

let dir;
let remote;
let checkout;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// The fake CLI: logs argv, answers `scenario[<command words>]` in order.
const FAKE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const [log, scenarioFile] = [process.env.FAKE_LOG, process.env.FAKE_SCENARIO];
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const scenario = JSON.parse(readFileSync(scenarioFile, 'utf8'));
const key = args.slice(0, 2).join(' ') === 'operation recover' ? 'recover' : args.slice(0, 2).join(' ');
const answers = scenario[key] ?? [];
const answer = answers.shift() ?? { exit: 1, json: { state: 'failed', message: 'unexpected command ' + key } };
writeFileSync(scenarioFile, JSON.stringify(scenario));
if (answer.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, answer.sleepMs);
for (const line of answer.stderr ?? []) process.stderr.write(line + '\\n');
// Holds the answer until the test has seen the stderr lines (they must arrive while the engine runs).
while (answer.waitFor && !existsSync(answer.waitFor)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.stdout.write(JSON.stringify(answer.json));
process.exit(answer.exit ?? 0);
`;

before(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-forced-'));
  remote = path.join(dir, 'remote.git');
  checkout = path.join(dir, 'frontend');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  const seed = path.join(dir, 'seed');
  git(dir, 'init', '-q', '-b', 'main', seed);
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) git(seed, 'config', k, v);
  writeFileSync(path.join(seed, 'a.txt'), 'main\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'main');
  git(seed, 'push', '-q', remote, 'main');
  git(seed, 'checkout', '-q', '-b', 'berry-demo');
  writeFileSync(path.join(seed, 'a.txt'), 'berry\n');
  git(seed, 'commit', '-q', '-am', 'berry');
  git(seed, 'push', '-q', remote, 'berry-demo');
  git(dir, 'clone', '-q', remote, checkout);
  writeFileSync(path.join(dir, 'fake-cli.mjs'), FAKE);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const remoteSha = (ref) => git(remote, 'rev-parse', ref);

function run(script, request, scenario = {}, env = {}) {
  const log = path.join(dir, `log-${Math.random().toString(16).slice(2)}.jsonl`);
  const scenarioFile = path.join(dir, `scenario-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(log, '');
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const done = spawnSync('python3', ['-I', script], {
    input: typeof request === 'string' ? request : JSON.stringify(request),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      FOLIWAKE_DEPLOY_SITE: 'ultra',
      FOLIWAKE_DEPLOY_FRONTEND: checkout,
      FOLIWAKE_DEPLOY_CLI: JSON.stringify([process.execPath, path.join(dir, 'fake-cli.mjs')]),
      FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records'),
      FAKE_LOG: log,
      FAKE_SCENARIO: scenarioFile,
      ...env,
    },
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  let output = null;
  try {
    output = JSON.parse(done.stdout);
  } catch {
    output = { raw: done.stdout, stderr: done.stderr };
  }
  return { status: done.status, output, calls, stdout: done.stdout };
}

/** run() without waiting: the forced command as a child process, with the path of its call log. */
function runAsync(script, request, scenario = {}, env = {}) {
  const log = path.join(dir, `log-${Math.random().toString(16).slice(2)}.jsonl`);
  const scenarioFile = path.join(dir, `scenario-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(log, '');
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const child = spawn('python3', ['-I', script], {
    env: { PATH: process.env.PATH, FOLIWAKE_DEPLOY_SITE: 'ultra', FOLIWAKE_DEPLOY_FRONTEND: checkout, FOLIWAKE_DEPLOY_CLI: JSON.stringify([process.execPath, path.join(dir, 'fake-cli.mjs')]), FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records'), FAKE_LOG: log, FAKE_SCENARIO: scenarioFile, ...env },
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stdin.end(JSON.stringify(request));
  const done = new Promise((resolve) => child.on('close', (status) => {
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    let output;
    try { output = JSON.parse(stdout); } catch { output = { raw: stdout }; }
    resolve({ status, output, calls });
  }));
  return { done, log };
}

describe('branch-preview key (branch-preview-deploy.py)', { skip: NO_PYTHON }, () => {
  test('update: exactly `branch update <branch> --rev <tip> --sequence <n> --site ultra --json`; output has URL and commit', () => {
    const sha = remoteSha('berry-demo');
    const url = 'https://berry-demo--ultra.example.net/';
    const res = run(BRANCH_SCRIPT, { action: 'update', branch: 'berry-demo', revision: sha, sequence: 1001, site: 'ultra' }, {
      'branch update': [{ json: op('branches.update', { state: 'done', branch: 'berry-demo', codeRelease: CD('a'), sourceRevision: `git:${sha}`, siteBranchUrl: url, host: 'berry-demo' }) }],
    });
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.calls, [['branch', 'update', 'berry-demo', '--rev', sha, '--sequence', '1001', '--site', 'ultra', '--json']]);
    assert.equal(res.output.url, url);
    assert.equal(res.output.revision, sha);
    assert.equal(res.output.codeRelease, CD('a'));
    assert.equal(res.output.state, 'done');
  });

  test('buildRef (a built branch): its tip is checked and prepared, the preview keeps the source branch name', () => {
    const sha = remoteSha('berry-demo');
    const env = { FOLIWAKE_DEPLOY_BUILD_PREFIX: 'builds/' };
    git(remote, 'update-ref', 'refs/heads/builds/feature', sha);
    // A leftover build of a branch that no longer exists (or never did) is not previewed.
    const orphan = run(BRANCH_SCRIPT, { action: 'update', branch: 'feature', buildRef: 'builds/feature', revision: sha, sequence: 1009, site: 'ultra' }, {}, env);
    assert.equal(orphan.output.state, 'superseded', JSON.stringify(orphan.output));
    assert.deepEqual(orphan.calls, [], 'no engine call without the source branch');
    git(remote, 'update-ref', 'refs/heads/feature', sha);
    const res = run(BRANCH_SCRIPT, { action: 'update', branch: 'feature', buildRef: 'builds/feature', revision: sha, sequence: 1010, site: 'ultra' }, {
      'branch update': [{ json: op('branches.update', { state: 'done', branch: 'feature', codeRelease: CD('a'), siteBranchUrl: 'https://feature--ultra.example.net/' }) }],
    }, env);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.calls, [['branch', 'update', 'feature', '--rev', sha, '--sequence', '1010', '--site', 'ultra', '--json']]);
    const stale = run(BRANCH_SCRIPT, { action: 'update', branch: 'feature', buildRef: 'builds/feature', revision: remoteSha('main'), sequence: 1011, site: 'ultra' }, {}, env);
    assert.equal(stale.output.state, 'superseded');
    assert.deepEqual(stale.calls, []);
    for (const [request, extra] of [
      [{ buildRef: 'builds/feature' }, {}], // not enabled on this server
      [{ buildRef: 'builds/other' }, env], // not exactly prefix + branch
      [{ buildRef: 'main' }, env],
      [{ buildRef: 'builds/feature', action: 'delete' }, env],
    ]) {
      const refused = run(BRANCH_SCRIPT, { action: 'update', branch: 'feature', revision: sha, sequence: 1012, site: 'ultra', ...request }, {}, extra);
      assert.equal(refused.output.state, 'refused', JSON.stringify(request));
      assert.deepEqual(refused.calls, []);
    }
    git(remote, 'update-ref', '-d', 'refs/heads/builds/feature');
    git(remote, 'update-ref', '-d', 'refs/heads/feature');
  });

  test('buildRef: a branch name of the full 100 characters is accepted with its prefix', () => {
    const sha = remoteSha('berry-demo');
    const env = { FOLIWAKE_DEPLOY_BUILD_PREFIX: 'builds/' };
    const branch = `f/${'x'.repeat(98)}`;
    assert.equal(branch.length, 100);
    git(remote, 'update-ref', `refs/heads/${branch}`, sha);
    git(remote, 'update-ref', `refs/heads/builds/${branch}`, sha);
    const res = run(BRANCH_SCRIPT, { action: 'update', branch, buildRef: `builds/${branch}`, revision: sha, sequence: 1013, site: 'ultra' }, {
      'branch update': [{ json: op('branches.update', { state: 'done', branch, codeRelease: CD('a') }) }],
    }, env);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.calls, [['branch', 'update', branch, '--rev', sha, '--sequence', '1013', '--site', 'ultra', '--json']]);
    const tooLong = run(BRANCH_SCRIPT, { action: 'update', branch: `${branch}y`, buildRef: `builds/${branch}y`, revision: sha, sequence: 1014, site: 'ultra' }, {}, env);
    assert.equal(tooLong.output.state, 'refused', 'the source branch keeps its own limit');
    for (const prefix of ['a..b/', 'x.lock/', '.hidden/', 'two/levels/']) {
      const bad = run(BRANCH_SCRIPT, { action: 'update', branch, buildRef: `${prefix}${branch}`, revision: sha, sequence: 1015, site: 'ultra' }, {}, { FOLIWAKE_DEPLOY_BUILD_PREFIX: prefix });
      assert.equal(bad.output.state, 'refused', prefix);
    }
    git(remote, 'update-ref', '-d', `refs/heads/${branch}`);
    git(remote, 'update-ref', '-d', `refs/heads/builds/${branch}`);
  });

  test('a revision that is no longer the branch tip is superseded without touching the engine', () => {
    const res = run(BRANCH_SCRIPT, { action: 'update', branch: 'berry-demo', revision: remoteSha('main'), sequence: 1002, site: 'ultra' });
    assert.equal(res.status, 0);
    assert.equal(res.output.state, 'superseded');
    assert.deepEqual(res.calls, []);
  });

  test('engine BRANCH_SUPERSEDED (a newer run committed first) is reported as superseded; BRANCH_CONFLICT is retried', () => {
    const sha = remoteSha('berry-demo');
    const res = run(BRANCH_SCRIPT, { action: 'update', branch: 'berry-demo', revision: sha, sequence: 1003, site: 'ultra' }, {
      'branch update': [{ exit: 1, json: op('branches.update', { state: 'failed', code: 'BRANCH_CONFLICT' }) }, { exit: 1, json: op('branches.update', { state: 'failed', code: 'BRANCH_SUPERSEDED', message: 'newer' }) }],
    });
    assert.equal(res.status, 0);
    assert.equal(res.output.state, 'superseded');
    assert.equal(res.calls.length, 2);
  });

  test('delete: `branch delete <branch> --sequence <n>`; never previewed is fine', () => {
    const res = run(BRANCH_SCRIPT, { action: 'delete', branch: 'gone', sequence: 1004, site: 'ultra' }, {
      'branch delete': [{ exit: 1, json: op('branches.remove', { state: 'failed', code: 'BRANCH_NOT_FOUND' }) }],
    });
    assert.equal(res.status, 0);
    assert.deepEqual(res.calls, [['branch', 'delete', 'gone', '--sequence', '1004', '--site', 'ultra', '--json']]);
  });

  test('the branch key cannot promote, roll back, publish, touch main or another site', () => {
    const sha = remoteSha('berry-demo');
    for (const request of [
      { action: 'deploy', revision: sha, sequence: 1, site: 'ultra' },
      { action: 'promote', branch: 'berry-demo', revision: sha, sequence: 1, site: 'ultra' },
      { action: 'rollback', to: CD('b'), site: 'ultra' },
      { action: 'publish', branch: 'berry-demo', sequence: 1, site: 'ultra' },
      { action: 'update', branch: 'main', revision: remoteSha('main'), sequence: 1, site: 'ultra' },
      { action: 'delete', branch: 'main', sequence: 1, site: 'ultra' },
      { action: 'update', branch: 'berry-demo', revision: sha, sequence: 1, site: 'other' },
      { action: 'update', branch: 'berry-demo', revision: sha, sequence: 1 },
      { action: 'update', branch: 'berry-demo', revision: sha, site: 'ultra' },
      { action: 'update', branch: 'berry-demo', revision: 'HEAD', sequence: 1, site: 'ultra' },
      { action: 'update', branch: '../x', revision: sha, sequence: 1, site: 'ultra' },
      { action: 'update', branch: 'berry-demo', revision: sha, sequence: true, site: 'ultra' },
      'not json',
    ]) {
      const res = run(BRANCH_SCRIPT, request);
      assert.equal(res.status, 1, JSON.stringify(request));
      assert.equal(res.output.state, 'refused', JSON.stringify(request));
      assert.deepEqual(res.calls, [], `no engine command for ${JSON.stringify(request)}`);
    }
    // Statically: the script names no production command at all.
    const source = readFileSync(BRANCH_SCRIPT, 'utf8');
    for (const word of ["'promote'", "'rollback'", "'publish'", "'prepare'", "'recover'"]) assert.ok(!source.includes(`('code', ${word})`) && !source.includes(`ALLOWED = {('code'`), word);
    assert.match(source, /ALLOWED = \{\('branch', 'update'\), \('branch', 'delete'\)\}/);
  });
});

describe('production key (frontend-production-deploy.py)', { skip: NO_PYTHON || PROD.skip }, () => {
  const SR = (c) => `sr_${c.repeat(32)}`;
  const gates = (failed = null) => ['prepared', 'pages', 'problems', 'contract', 'live'].map((gate) => ({ gate, ok: gate !== failed, detail: gate === failed ? `${gate} failed` : `${gate} ok` }));
  const rebuild = { state: 'done', operationId: 'op_1', siteRelease: SR('2'), generation: 5, codeRelease: CD('c'), diagnostics: [], warnings: [], delivery: null };
  // `code deploy --json` prints the core code.deploy answer (src/core/code/schemas.ts).
  const deployed = (fields = {}) => ({ json: { result: 'released', mode: 'auto', revision: 'x', codeRelease: CD('c'), previewRelease: SR('2'), expect: `${SR('2')}@${CD('c')}`, siteRelease: SR('3'), previousSiteRelease: SR('1'), code: null, reason: null, gates: gates(), rebuild, release: { state: 'committed', operationId: 'op_2', siteRelease: SR('3'), generation: 6, delivery: { state: 'done', reason: null } }, at: '2026-11-11T10:00:00.000Z', ...fields } });
  const prepared = (fields = {}) => deployed({ result: 'prepared', siteRelease: null, previousSiteRelease: null, release: null, ...fields });
  const rolled = (result = {}, operation = {}) => ({ json: { id: `co_${'1'.repeat(32)}`, kind: 'rollback', state: 'succeeded', delivery: { state: 'done' }, result: { state: 'done', code: null, message: null, operationId: 'op_r', siteRelease: SR('3'), generation: 8, delivery: { state: 'done', reason: null }, ...result }, ...operation } });
  const words = (calls) => calls.map((c) => c.slice(0, 2).join(' ').replace('operation recover', 'recover'));

  test('deploy: ONE engine command for the exact main SHA and the run id; released when the checks pass', () => {
    const sha = remoteSha('main');
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2001, site: 'ultra' }, { 'code deploy': [deployed()] });
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.calls, [['code', 'deploy', '--rev', sha, '--sequence', '2001', '--site', 'ultra', '--json']]);
    const record = res.output;
    assert.equal(record.result, 'released');
    assert.equal(record.mainCommit, sha);
    assert.equal(record.codeRelease, CD('c'));
    assert.equal(record.previewRelease, SR('2'));
    assert.equal(record.siteRelease, SR('3'));
    assert.equal(record.previousSiteRelease, SR('1'));
    assert.equal(record.liveChanged, true);
    assert.equal(record.delivered, true);
    assert.equal(record.gates.length, 5);
    const stored = JSON.parse(readFileSync(path.join(dir, 'records', record.record), 'utf8'));
    assert.equal(stored.result, 'released');
  });

  test('deploy released with its cache refresh pending: recover finishes it, else exit 3', () => {
    const sha = remoteSha('main');
    const pending = deployed({ release: { state: 'committed', operationId: 'op_2', siteRelease: SR('3'), generation: 6, delivery: { state: 'pending', reason: 'purge failed' } } });
    const stuck = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2010, site: 'ultra' }, { 'code deploy': [{ exit: 3, json: pending.json }], recover: [{ exit: 3, json: { state: 'pending' } }] }, { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-refresh') });
    assert.equal(stuck.status, 3, stuck.stdout);
    assert.equal(stuck.output.result, 'released');
    assert.equal(stuck.output.delivered, false);
    const done = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2011, site: 'ultra' }, { 'code deploy': [pending], recover: [{ json: { state: 'done' } }] }, { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-refresh') });
    assert.equal(done.status, 0, done.stdout);
    assert.deepEqual(words(done.calls), ['code deploy', 'recover']);
  });

  test('a re-run of a deploy whose code is live already (after success or a crash after the commit): released, recover settles it', () => {
    const sha = remoteSha('main');
    const env = { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-rerun') };
    const already = deployed({ code: 'ALREADY_LIVE', reason: 'This code is live already.', rebuild: null, release: null, gates: [] });
    const done = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2020, site: 'ultra' }, { 'code deploy': [already], recover: [{ json: { state: 'done' } }] }, env);
    assert.equal(done.status, 0, done.stdout);
    assert.equal(done.output.result, 'released');
    assert.equal(done.output.code, 'ALREADY_LIVE');
    assert.equal(done.output.liveChanged, false);
    assert.equal(done.output.delivered, true);
    assert.deepEqual(words(done.calls), ['code deploy', 'recover']);
    const pending = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2020, site: 'ultra' }, { 'code deploy': [already], recover: [{ exit: 3, json: { state: 'pending' } }] }, env);
    assert.equal(pending.status, 3, pending.stdout);
    assert.equal(pending.output.delivered, false);
  });

  test('deploy held by a check: "prepared", held, exit 1 with the reason; live unchanged', () => {
    const sha = remoteSha('main');
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2003, site: 'ultra' }, { 'code deploy': [{ exit: 1, ...prepared({ code: 'RELEASE_HELD', reason: 'Not released: problems failed The new code waits in preview; live is unchanged.', gates: gates('problems') }) }] });
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.output.result, 'prepared');
    assert.equal(res.output.held, true);
    assert.equal(res.output.code, 'RELEASE_HELD');
    assert.match(res.output.message, /waits in preview/);
    assert.equal(res.output.liveChanged, false);
    assert.equal(res.output.expect, `${SR('2')}@${CD('c')}`);
    assert.deepEqual(res.output.gates.filter((g) => !g.ok).map((g) => g.gate), ['problems']);
  });

  test('deploy of a manual site: "prepared", exit 0; the owner releases it in the admin', () => {
    const sha = remoteSha('main');
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2004, site: 'ultra' }, { 'code deploy': [prepared({ mode: 'manual', gates: [], reason: 'This site releases new code by hand' })] });
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.output.result, 'prepared');
    assert.equal(res.output.held, false);
    assert.equal(res.output.mode, 'manual');
    assert.match(res.output.message, /Live is unchanged until the release is made/);
  });

  test('deploy progress: the engine\'s stderr reaches the command\'s stderr while the engine runs, readable; stdout is the record only', { timeout: 30_000 }, async () => {
    const sha = remoteSha('main');
    const go = path.join(dir, `go-${Math.random().toString(16).slice(2)}`);
    const event = {
      '@timestamp': '2026-11-12T10:00:00.000Z',
      level: 'info',
      logger: 'foliwake.progress',
      message: '[code deploy] rebuild: 3 of 9 pages, 40 store requests',
      properties: { event: 'progress', step: 'rebuild', done: 3, total: 9 },
    };
    const warning = { ...event, level: 'warning', logger: 'foliwake.deploy', message: 'something to look at' };
    const answer = { ...deployed(), stderr: [JSON.stringify(event), JSON.stringify(warning), 'not JSON: as it is'], waitFor: go };
    const logFile = path.join(dir, `log-${Math.random().toString(16).slice(2)}.jsonl`);
    const scenarioFile = path.join(dir, `scenario-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(logFile, '');
    writeFileSync(scenarioFile, JSON.stringify({ 'code deploy': [answer] }));
    const child = spawn('python3', ['-I', PROD_SCRIPT], {
      env: {
        PATH: process.env.PATH,
        FOLIWAKE_DEPLOY_SITE: 'ultra',
        FOLIWAKE_DEPLOY_FRONTEND: checkout,
        FOLIWAKE_DEPLOY_CLI: JSON.stringify([process.execPath, path.join(dir, 'fake-cli.mjs')]),
        FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-progress'),
        FAKE_LOG: logFile,
        FAKE_SCENARIO: scenarioFile,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    const streamed = new Promise((resolve) => child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.includes('not JSON')) resolve();
    }));
    child.stdin.end(JSON.stringify({ action: 'deploy', revision: sha, sequence: 2100, site: 'ultra' }));
    await streamed; // before the engine answered: it waits for `go`
    assert.equal(stdout, '', 'nothing on stdout before the engine answered');
    writeFileSync(go, '');
    const status = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(status, 0, stdout + stderr);
    assert.deepEqual(stderr.split('\n').filter(Boolean), [
      '2026-11-12T10:00:00.000Z [code deploy] rebuild: 3 of 9 pages, 40 store requests',
      '2026-11-12T10:00:00.000Z WARNING: something to look at',
      'not JSON: as it is',
    ]);
    assert.equal(JSON.parse(stdout).result, 'released');
  });

  test('a deploy record keeps the deploy\'s operation and timings; the job summary shows the time of each step', () => {
    const sha = remoteSha('main');
    const timings = {
      totalMs: 61234,
      steps: { codePrepare: 1500, liveCheck: 40, rebuild: 52000, review: 300, release: 7394 },
      stepStore: { rebuild: { requests: 900, requestMs: 1, bytesDown: 0 } },
      pagesBuilt: 42,
      store: { requests: 1200, get: 1, put: 1, notModified: 0, bytesDown: 0, bytesUp: 0 },
      concurrency: 16,
    };
    const request = { action: 'deploy', revision: sha, sequence: 2110, site: 'ultra' };
    const scenario = { 'code deploy': [deployed({ operation: `co_${'3'.repeat(32)}`, timings })] };
    const res = run(PROD_SCRIPT, request, scenario, { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-timings') });
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.output.operation, `co_${'3'.repeat(32)}`);
    assert.deepEqual(res.output.timings, timings);
    const result = path.join(dir, 'result-timings.json');
    const summary = path.join(dir, 'summary-timings.md');
    writeFileSync(result, JSON.stringify(res.output));
    writeFileSync(summary, '');
    const report = spawnSync('python3', ['-I', REPORT_SCRIPT, 'production', result], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: path.join(dir, 'output-timings'), GITHUB_STEP_SUMMARY: summary },
    });
    assert.equal(report.status, 0, report.stderr);
    const text = readFileSync(summary, 'utf8');
    assert.match(text, /- operation: `co_3{32}`/);
    assert.match(text, /- took: `61\.2 s`; pages built: `42`; store requests: `1200`/);
    assert.match(text, /\| step \| time \| store requests \|/);
    assert.match(text, /\| rebuild \| 52\.0 s \| 900 \|/);
    assert.match(text, /\| release \| 7\.4 s \| {2}\|/);
  });

  test('the production key can no longer promote, prepare separately or commit a migration', () => {
    const line = readFileSync(PROD_SCRIPT, 'utf8').split('\n').find((l) => l.startsWith('ALLOWED ='));
    assert.equal(line, "ALLOWED = {('code', 'deploy'), ('release', 'rollback'), ('site', 'status'), ('operation', 'recover')}");
  });

  test('a run whose commit is no longer the tip of main is superseded; nothing is deployed', () => {
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: remoteSha('berry-demo'), sequence: 2002, site: 'ultra' });
    assert.equal(res.status, 0);
    assert.equal(res.output.result, 'superseded');
    assert.deepEqual(res.calls, []);
  });

  test('a rebuild the engine refuses: "failed", exit 1 with its code, diagnostics and what to do; live unchanged', () => {
    const sha = remoteSha('main');
    const diagnostics = [{ code: 'BLOCKS_UNKNOWN', severity: 'error', file: 'lessons/a.md', line: 3, column: 1, message: '`:::dsl` is not a block of this site.', fix: null }];
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2005, site: 'ultra' }, {
      'code deploy': [{ exit: 1, json: { result: 'failed', mode: 'auto', revision: sha, codeRelease: CD('c'), previewRelease: null, expect: null, siteRelease: null, previousSiteRelease: null, code: 'PUBLISH_CONTENT_INVALID', reason: 'The pages could not be rebuilt against this code: Selected pages have content errors. Live is unchanged.', gates: [], rebuild: { ...rebuild, state: 'failed', siteRelease: null, code: 'PUBLISH_CONTENT_INVALID', diagnostics }, release: null, at: 'x' } }],
    });
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'failed');
    assert.equal(res.output.code, 'PUBLISH_CONTENT_INVALID');
    assert.deepEqual(res.output.diagnostics, diagnostics);
    assert.match(res.output.message, /Live is unchanged/);
  });

  test('no JSON from the engine is a failure', () => {
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: remoteSha('main'), sequence: 2006, site: 'ultra' }, { 'code deploy': [{ exit: 1, json: 'not an object' }] });
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'failed');
  });

  test('a built branch can be the production branch (FOLIWAKE_DEPLOY_MAIN_BRANCH)', () => {
    const sha = remoteSha('berry-demo');
    const res = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 2007, site: 'ultra' }, { 'code deploy': [deployed()] }, { FOLIWAKE_DEPLOY_MAIN_BRANCH: 'berry-demo' });
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.output.result, 'released');
  });

  const statusOf = ({ live = SR('1'), back = SR('0'), liveIsRollback = false } = {}) => ({ json: { live: { site_release: live }, codeRollout: { pending: null, lastAttempt: null, rollbackTo: liveIsRollback ? null : back, liveIsRollback }, operations: [] } });

  test('rollback "previous": one step back from live, with the caller\'s expect; delivered', () => {
    const res = run(PROD_SCRIPT, { action: 'rollback', to: 'previous', expect: SR('1'), site: 'ultra' }, { 'site status': [statusOf()], 'release rollback': [rolled()] });
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.calls, [['site', 'status', '--site', 'ultra', '--json'], ['release', 'rollback', SR('0'), '--expect', SR('1'), '--site', 'ultra', '--json']]);
    assert.equal(res.output.result, 'committed');
    assert.equal(res.output.delivered, true);
    assert.equal(run(PROD_SCRIPT, { action: 'status', site: 'ultra' }).output.action, 'rollback');
  });

  test('rollback needs the caller\'s expect and refuses when live is no longer it; nothing is rolled back', () => {
    const missing = run(PROD_SCRIPT, { action: 'rollback', to: 'previous', site: 'ultra' }, { 'site status': [statusOf()] });
    assert.equal(missing.output.result, 'refused');
    assert.deepEqual(missing.calls, []);
    const moved = run(PROD_SCRIPT, { action: 'rollback', to: SR('0'), expect: SR('9'), site: 'ultra' }, { 'site status': [statusOf()] });
    assert.equal(moved.status, 1);
    assert.equal(moved.output.result, 'superseded');
    assert.deepEqual(words(moved.calls), ['site status']);
  });

  test('rollback "previous" when the live release is itself a rollback is refused, without any local history', () => {
    // operations: [] — the rollback was made through another state database; the live release says so.
    const res = run(PROD_SCRIPT, { action: 'rollback', to: 'previous', expect: SR('1'), site: 'ultra' }, { 'site status': [statusOf({ liveIsRollback: true })] });
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'refused');
    assert.match(res.output.message, /already a rollback/);
    assert.deepEqual(words(res.calls), ['site status']);
  });

  test('rollback to a named site release; a pending refresh is finished by recover, else exit 3', () => {
    const env = { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-rollback') };
    const pending = rolled({ state: 'committed', delivery: { state: 'pending', reason: null } }, { delivery: { state: 'pending', reason: 'the cache purge failed' } });
    const first = run(PROD_SCRIPT, { action: 'rollback', to: SR('0'), expect: SR('1'), site: 'ultra' }, { 'site status': [statusOf()], 'release rollback': [{ exit: 3, json: pending.json }], recover: [{ exit: 3, json: { state: 'pending' } }] }, env);
    assert.equal(first.status, 3, first.stdout);
    assert.equal(first.output.delivered, false);
    assert.equal(first.output.cacheRefresh.state, 'pending');
    const recovered = run(PROD_SCRIPT, { action: 'rollback', to: SR('0'), expect: SR('1'), site: 'ultra' }, { 'site status': [statusOf()], 'release rollback': [pending], recover: [{ json: { state: 'done' } }] }, env);
    assert.equal(recovered.status, 0, recovered.stdout);
    assert.equal(recovered.output.delivered, true);
    assert.deepEqual(words(recovered.calls), ['site status', 'release rollback', 'recover']);
  });

  test('a rollback refused by the engine (live moved on) exits 1, superseded', () => {
    const res = run(PROD_SCRIPT, { action: 'rollback', to: SR('0'), expect: SR('1'), site: 'ultra' }, { 'site status': [statusOf()], 'release rollback': [rolled({ state: 'superseded', code: 'PUBLISH_SUPERSEDED', message: 'Live changed.', siteRelease: null, generation: null, delivery: null }, { state: 'failed', delivery: undefined, error: { code: 'PUBLISH_SUPERSEDED', category: 'conflict', retryable: false, message: 'Live changed.' } })].map((answer) => ({ exit: 1, ...answer })) });
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'superseded');
  });

  test('code-only rollback is not available to the production key (it has no expect)', () => {
    const res = run(PROD_SCRIPT, { action: 'rollback', to: CD('d'), expect: SR('1'), site: 'ultra' });
    assert.equal(res.status, 1);
    assert.equal(res.output.result, 'refused');
    assert.deepEqual(res.calls, []);
    assert.doesNotMatch(readFileSync(PROD_SCRIPT, 'utf8').split('\n').find((line) => line.startsWith('ALLOWED =')), /'code', 'rollback'/);
  });

  test('deploy ordering under contention: an older run waiting for the lock sees the newer run\'s record and is superseded', async () => {
    // The record used to be written after the lock was released.
    const sha = remoteSha('main');
    for (let round = 0; round < 5; round++) {
      const env = { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, `records-race-${round}`) };
      const newer = runAsync(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 7001 + 2 * round, site: 'ultra' }, { 'code deploy': [{ ...prepared({ mode: 'manual' }), sleepMs: 300 }] }, env);
      // The newer run holds the lock once it called the engine.
      while (!readFileSync(newer.log, 'utf8').includes('"deploy"')) await new Promise((resolve) => setTimeout(resolve, 10));
      const older = runAsync(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 7000 + 2 * round, site: 'ultra' }, { 'code deploy': [prepared({ mode: 'manual' })] }, env);
      const [n, o] = await Promise.all([newer.done, older.done]);
      assert.equal(n.output.result, 'prepared', JSON.stringify(n.output));
      assert.equal(o.output.result, 'superseded', `round ${round}: ${JSON.stringify(o.output)}`);
      assert.deepEqual(o.calls, [], 'the older run calls no engine command');
    }
  });

  test('deploy ordering: a lower sequence than a prepared or released deploy is superseded; a re-run of the newest is not', () => {
    const env = { FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records-order') };
    const sha = remoteSha('main');
    const scenario = () => ({ 'code deploy': [deployed()] });
    assert.equal(run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 5000, site: 'ultra', sourceRevision: 'a'.repeat(40) }, scenario(), env).output.sourceCommit, 'a'.repeat(40));
    const older = run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 4999, site: 'ultra' }, scenario(), env);
    assert.equal(older.output.result, 'superseded');
    assert.deepEqual(older.calls, []);
    assert.equal(run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 5000, site: 'ultra' }, scenario(), env).output.result, 'released');
    assert.equal(run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 5001, site: 'ultra', sourceRevision: 'nope' }, scenario(), env).output.result, 'refused');
  });

  test('records: quick re-runs of one commit never overwrite each other; "newest" is recordedAtNs, not file names', () => {
    const records = path.join(dir, 'records-regression');
    const env = { FOLIWAKE_DEPLOY_RECORDS: records };
    const sha = remoteSha('main');
    for (let i = 0; i < 3; i++) assert.equal(run(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: 3000 + i, site: 'ultra' }, { 'code deploy': [deployed()] }, env).status, 0);
    const files = readdirSync(records);
    assert.equal(files.length, 3, files.join(', '));
    const stored = files.map((name) => JSON.parse(readFileSync(path.join(records, name), 'utf8')));
    assert.deepEqual(stored.map((r) => r.sequence).sort(), [3000, 3001, 3002]);
    writeFileSync(path.join(records, 'zzzz-deploy-old.json'), JSON.stringify({ action: 'rollback', result: 'committed', recordedAtNs: 1 }));
    assert.equal(run(PROD_SCRIPT, { action: 'status', site: 'ultra' }, {}, env).output.sequence, 3002, 'status shows the newest record');
  });

  test('the production key refuses branch-preview actions, other sites and malformed requests', () => {
    for (const request of [
      { action: 'update', branch: 'berry-demo', revision: remoteSha('berry-demo'), sequence: 1, site: 'ultra' },
      { action: 'delete', branch: 'berry-demo', sequence: 1, site: 'ultra' },
      { action: 'deploy', revision: remoteSha('main'), sequence: 1, site: 'other' },
      { action: 'deploy', revision: 'main', sequence: 1, site: 'ultra' },
      { action: 'deploy', revision: remoteSha('main'), site: 'ultra' },
      { action: 'rollback', to: 'cd_nope', site: 'ultra' },
      { action: 'rollback', to: 'sr_nope', site: 'ultra' },
      { action: 'rollback', to: 'previous', site: 'ultra' },
    ]) {
      const res = run(PROD_SCRIPT, request);
      assert.equal(res.status, 1, JSON.stringify(request));
      assert.equal(res.output.result, 'refused', JSON.stringify(request));
      assert.deepEqual(res.calls, [], JSON.stringify(request));
    }
  });
});
