// Local, isolated end-to-end run of the hosted frontend deployment: the real CLI on a
// fresh `foliwake-test-*` bucket of the local store, `serve all` with a
// `<branch>--<site>.foliwake.test` branch host domain, a local bare Git
// remote, both server forced commands (branch previews and production), and
// a fake cache endpoint whose purges can be made to fail.
//
// Frontend: by default a synthetic frontend built from this repository's demo
// files. With FOLIWAKE_DEMO_FRONTEND=<git repository or worktree> it uses that
// repository's main and berry-demo instead (refs FOLIWAKE_DEMO_MAIN_REF /
// FOLIWAKE_DEMO_BRANCH_REF, default refs/remotes/origin/{main,berry-demo};
// FOLIWAKE_DEMO_BRANCH_SHA checks the berry-demo commit), read-only.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { PROJECT_ROOT } from '../integration/helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { deployScript } from '../deploy/deploy-scripts.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const BRANCH_SCRIPT = path.join(PROJECT_ROOT, 'deploy/branch-previews/branch-preview-deploy.py');
const PROD = deployScript(PROJECT_ROOT, 'deploy/frontend-production/frontend-production-deploy.py');
const PROD_SCRIPT = PROD.file;
const DOMAIN = 'foliwake.test';
const TOKEN = `hosted-deploy-preview-${randomBytes(12).toString('hex')}`;
const PURGE = `hosted-deploy-purge-${randomBytes(12).toString('hex')}`;
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const ENDPOINT = process.env.FOLIWAKE_S3_ENDPOINT ?? 'http://127.0.0.1:8333';
const BUCKET = `foliwake-test-hfd-${randomBytes(4).toString('hex')}`;

const skip = process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1' : spawnSync('python3', ['--version']).status !== 0 ? 'python3 is not available' : false;

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];
const mainOf = (html) => /<main>([\s\S]*)<\/main>/.exec(html)?.[1];

function request(port, pathname, host, headers = AUTH) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, agent: false, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

// A cache endpoint for BAN requests, in a child process (the test blocks in
// spawnSync while the CLI purges). Raw TCP: BAN is not a method Node parses.
// A `fail` file next to it makes it answer 503; every answer is logged.
async function fakeCache(dir) {
  const flag = path.join(dir, 'cache-fail');
  const log = path.join(dir, 'cache-log');
  writeFileSync(log, '');
  const code = `
    const net = require('node:net'); const fs = require('node:fs');
    const server = net.createServer((socket) => socket.once('data', () => {
      const fail = fs.existsSync(${JSON.stringify(flag)});
      fs.appendFileSync(${JSON.stringify(log)}, fail ? 'fail\\n' : 'ok\\n');
      socket.end(fail ? 'HTTP/1.1 503 Service Unavailable\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n' : 'HTTP/1.1 200 OK\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n');
    }));
    server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve) => child.stdout.once('data', (chunk) => resolve(Number(String(chunk).trim()))));
  return {
    port,
    fail(on) {
      if (on) writeFileSync(flag, '');
      else rmSync(flag, { force: true });
    },
    bans: () => readFileSync(log, 'utf8').split('\n').filter((line) => line === 'ok').length,
    close: () => child.kill('SIGTERM'),
  };
}

describe('hosted frontend deployment, local end to end', { skip }, () => {
  let dir;
  let remote;
  let work; // a developer clone that pushes
  let server; // the server's frontend checkout (code root)
  let env;
  let serve;
  let cache;
  let ports;
  let berrySha;
  let usedComponent;
  const seq = { n: 1000 };
  const next = () => ++seq.n;

  const cli = (...args) => {
    const done = spawnSync(process.execPath, [CLI, ...args, '--site', 'ultra'], { cwd: server, env, encoding: 'utf8' });
    return { status: done.status, stdout: done.stdout, stderr: done.stderr, json: (() => { try { return JSON.parse(done.stdout); } catch { return null; } })() };
  };
  const script = (file, request) => {
    const done = spawnSync('python3', ['-I', file], { input: JSON.stringify({ site: 'ultra', ...request }), env, encoding: 'utf8' });
    let output;
    try {
      output = JSON.parse(done.stdout);
    } catch {
      output = { raw: done.stdout, stderr: done.stderr };
    }
    return { status: done.status, output };
  };
  const push = (branch, mutate, message) => {
    git(work, 'checkout', '-q', branch);
    mutate();
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', message);
    git(work, 'push', '-q', 'origin', branch);
    return git(work, 'rev-parse', 'HEAD');
  };
  const appendCss = (marker) => () => writeFileSync(path.join(work, 'styles/styles.css'), `${readFileSync(path.join(work, 'styles/styles.css'), 'utf8')}\n/* ${marker} */\n`);
  const page = (host, pathname = '/') => request(ports.preview, pathname, host);
  const livePage = (pathname = '/') => request(ports.live, pathname, `demo.${DOMAIN}`, {});
  const bh = (name) => `${name}--ultra.${DOMAIN}`;

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-hosted-deploy-'));
    remote = path.join(dir, 'remote.git');
    work = path.join(dir, 'work');
    server = path.join(dir, 'server-frontend');
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    const source = process.env.FOLIWAKE_DEMO_FRONTEND;
    if (source) {
      const mainRef = process.env.FOLIWAKE_DEMO_MAIN_REF ?? 'refs/remotes/origin/main';
      const branchRef = process.env.FOLIWAKE_DEMO_BRANCH_REF ?? 'refs/remotes/origin/berry-demo';
      git(remote, 'fetch', '-q', '--no-tags', source, `+${mainRef}:refs/heads/main`, `+${branchRef}:refs/heads/berry-demo`);
      git(dir, 'clone', '-q', remote, work);
    } else {
      git(dir, 'clone', '-q', remote, work);
      for (const sub of ['components', 'scripts', 'styles', 'content']) cpSync(path.join(PROJECT_ROOT, sub), path.join(work, sub), { recursive: true });
      for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
      git(work, 'add', '-A');
      git(work, 'commit', '-q', '-m', 'main');
      git(work, 'push', '-q', 'origin', 'main');
      git(work, 'checkout', '-q', '-b', 'berry-demo');
      appendCss('plum and yellow berry demo')();
      git(work, 'commit', '-q', '-am', 'berry demo');
      git(work, 'push', '-q', 'origin', 'berry-demo');
      git(work, 'checkout', '-q', 'main');
    }
    for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
    git(work, 'fetch', '-q', 'origin');
    if (!git(work, 'branch', '--list', 'berry-demo')) git(work, 'branch', '-q', '--track', 'berry-demo', 'origin/berry-demo');
    berrySha = git(remote, 'rev-parse', 'refs/heads/berry-demo');
    if (process.env.FOLIWAKE_DEMO_BRANCH_SHA) assert.ok(berrySha.startsWith(process.env.FOLIWAKE_DEMO_BRANCH_SHA), `berry-demo is ${berrySha}`);
    git(dir, 'clone', '-q', remote, server);

    // Content: the frontend's own content folder at main (Gadget lessons or the engine demo).
    const content = path.join(dir, 'content');
    cpSync(path.join(work, 'content'), content, { recursive: true });
    const markdown = readdirSync(content, { recursive: true }).filter((f) => String(f).endsWith('.md')).map((f) => readFileSync(path.join(content, String(f)), 'utf8'));
    const declared = Object.keys(JSON.parse(readFileSync(path.join(work, 'components/components.json'), 'utf8')).components);
    usedComponent = declared.find((name) => markdown.some((text) => text.includes(`name: ${name}`)));
    assert.ok(usedComponent, 'the content uses a declared component');

    cache = await fakeCache(dir);
    ports = { live: await freePort(), preview: await freePort() };
    const config = {
      version: 1,
      listeners: { livePort: ports.live, previewPort: ports.preview },
      cache: { url: `http://127.0.0.1:${cache.port}` },
      sites: [{
        id: 'ultra',
        code: { root: server, repository: null },
        sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: content } }],
        storage: { endpoint: ENDPOINT, bucket: BUCKET },
        stateDir: path.join(dir, 'state'),
        liveHosts: [`demo.${DOMAIN}`],
        previewBaseHost: `preview.${DOMAIN}`,
        branchHostDomain: DOMAIN,
        previewTokenEnv: 'FOLIWAKE_TEST_HOSTED_PREVIEW_TOKEN',
        cache: { purgeTokenEnv: 'FOLIWAKE_TEST_HOSTED_PURGE_TOKEN' },
        // The review-then-Release flow first; the last test switches to `auto` (merge to main = release).
        codeRelease: 'manual',
      }],
    };
    writeFileSync(path.join(dir, 'foliwake.config.json'), JSON.stringify(config, null, 2));
    env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      FOLIWAKE_CONFIG: path.join(dir, 'foliwake.config.json'),
      FOLIWAKE_SETTLE_DELAY_MS: '200',
      FOLIWAKE_TEST_HOSTED_PREVIEW_TOKEN: TOKEN,
      FOLIWAKE_TEST_HOSTED_PURGE_TOKEN: PURGE,
      FOLIWAKE_HOST_LEDGER_DIR: path.join(dir, 'ledger'),
      NODE_NO_WARNINGS: '1',
      FOLIWAKE_DEPLOY_SITE: 'ultra',
      FOLIWAKE_DEPLOY_FRONTEND: server,
      FOLIWAKE_DEPLOY_CLI: JSON.stringify([process.execPath, CLI]),
      FOLIWAKE_DEPLOY_RECORDS: path.join(dir, 'records'),
      FOLIWAKE_DEPLOY_WAIT_TIMEOUT: '3',
    };
    const init = cli('code', 'prepare', '--rev', 'main');
    assert.equal(init.status, 0, `${init.stdout}${init.stderr}`);
    const pages = cli('page', 'changes', '--json').json?.pages?.map((p) => p.id).filter(Boolean) ?? [];
    assert.ok(pages.length > 0, 'pages to publish');
    const published = cli('publish', ...pages, '--wait');
    assert.equal(published.status, 0, `${published.stdout}${published.stderr}`);
    // Preview content: an unpublished draft on the home page.
    const home = readdirSync(content).find((f) => f === 'index.md') ?? readdirSync(content).find((f) => f.endsWith('.md'));
    writeFileSync(path.join(content, home), `${readFileSync(path.join(content, home), 'utf8')}\n\nUnpublished preview draft paragraph.\n`);
    const previewed = cli('preview');
    assert.equal(previewed.status, 0, `${previewed.stdout}${previewed.stderr}`);

    serve = spawn(process.execPath, [CLI, 'serve', 'all'], { cwd: server, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    serve.stdout.on('data', (c) => (output += c));
    serve.stderr.on('data', (c) => (output += c));
    for (let i = 0; i < 100 && !/Press Ctrl\+C/.test(output); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(output, /Press Ctrl\+C/, output);
  });

  after(async () => {
    serve?.kill('SIGTERM');
    await cache?.close();
    await deleteTestBucket({ endpoint: ENDPOINT, bucket: BUCKET, region: 'us-east-1', accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' }).catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  let liveBefore;
  let plainBefore;
  const cds = {};

  test('two branch pushes: berry-demo and a second branch with different code, same preview content, live untouched', async () => {
    liveBefore = await livePage();
    plainBefore = await page(`preview.${DOMAIN}`);
    assert.equal(liveBefore.status, 200);
    const berry = script(BRANCH_SCRIPT, { action: 'update', branch: 'berry-demo', revision: berrySha, sequence: next() });
    assert.equal(berry.status, 0, JSON.stringify(berry.output));
    assert.equal(berry.output.url, `http://berry-demo--ultra.${DOMAIN}:${ports.preview}/`);
    assert.equal(berry.output.revision, berrySha);
    cds.berry = berry.output.codeRelease;
    git(work, 'checkout', '-q', '-b', 'green-demo', 'origin/main');
    git(work, 'push', '-q', '-u', 'origin', 'green-demo');
    const greenRev = push('green-demo', appendCss('green demo'), 'green demo');
    const green = script(BRANCH_SCRIPT, { action: 'update', branch: 'green-demo', revision: greenRev, sequence: next() });
    assert.equal(green.status, 0, JSON.stringify(green.output));
    cds.green = green.output.codeRelease;
    cds.greenRev = greenRev;
    assert.notEqual(cds.berry, cds.green);

    const b = await page(bh('berry-demo'));
    const g = await page(bh('green-demo'));
    assert.equal(b.status, 200, b.text);
    assert.equal(g.status, 200, g.text);
    assert.deepEqual(codeIdsIn(b.text), [cds.berry]);
    assert.deepEqual(codeIdsIn(g.text), [cds.green]);
    assert.equal(mainOf(b.text), mainOf(g.text), 'identical preview content');
    assert.match(mainOf(b.text), /Unpublished preview draft paragraph/);
    const resolved = cli('branch', 'history', 'berry-demo', '--json').json;
    assert.equal(resolved.selections[0].sourceRevision, `git:${berrySha}`, 'exact pushed commit');
    // Feature-branch activity left live and the plain preview as they were.
    assert.equal((await livePage()).text, liveBefore.text);
    assert.equal((await page(`preview.${DOMAIN}`)).text, plainBefore.text);
    assert.doesNotMatch(liveBefore.text, /Unpublished preview draft/);
  });

  test('auth, unknown hosts and the reserved company form', async () => {
    for (const headers of [{}, { Authorization: `Basic ${Buffer.from('preview:wrong-token-0123456789abcdef').toString('base64')}` }]) {
      const res = await request(ports.preview, '/', bh('berry-demo'), headers);
      assert.equal(res.status, 401);
      assert.doesNotMatch(res.text, /berry|draft/i);
    }
    for (const host of [`berry-demo--nosuchsite.${DOMAIN}`, `berry-demo--ultra--acme.${DOMAIN}`, `random.${DOMAIN}`]) {
      const res = await page(host);
      assert.equal(res.status, 404, host);
      assert.equal(res.text, 'Unknown host\n');
    }
    assert.equal((await page(bh('nobody-owns-this'))).status, 404);
  });

  test('a later push updates only its branch; assets stay pinned to one release', async () => {
    const rev = push('green-demo', appendCss('green demo, second push'), 'green 2');
    const res = script(BRANCH_SCRIPT, { action: 'update', branch: 'green-demo', revision: rev, sequence: next() });
    assert.equal(res.status, 0, JSON.stringify(res.output));
    const g = await page(bh('green-demo'));
    assert.deepEqual(codeIdsIn(g.text), [res.output.codeRelease]);
    assert.deepEqual(codeIdsIn((await page(bh('berry-demo'))).text), [cds.berry], 'berry-demo unchanged');
    const css = await page(bh('green-demo'), `/code/${res.output.codeRelease}/styles/styles.css`);
    assert.match(css.text, /green demo, second push/);
    assert.equal((await page(bh('green-demo'), `/code/${cds.berry}/styles/styles.css`)).status, 404);
    cds.green2 = res.output.codeRelease;
    cds.green2Rev = rev;
  });

  test('out-of-order completion: an older run is superseded (tip check, then the engine sequence)', async () => {
    const old = script(BRANCH_SCRIPT, { action: 'update', branch: 'green-demo', revision: cds.greenRev, sequence: seq.n - 1 });
    assert.equal(old.status, 0);
    assert.equal(old.output.state, 'superseded');
    // Bypass the tip check: the engine still refuses the older sequence.
    const engine = cli('branch', 'update', 'green-demo', '--rev', cds.greenRev, '--sequence', String(seq.n - 1), '--json');
    assert.equal(engine.status, 1);
    assert.equal(engine.json.error.code, 'BRANCH_SUPERSEDED');
    assert.equal(engine.json.result.code, 'BRANCH_SUPERSEDED', 'the engine outcome is kept with the refusal');
    assert.deepEqual(codeIdsIn((await page(bh('green-demo'))).text), [cds.green2]);
  });

  test('deletion, revival and a delayed delete', async () => {
    git(work, 'push', '-q', 'origin', '--delete', 'green-demo');
    const deleteSeq = next();
    const del = script(BRANCH_SCRIPT, { action: 'delete', branch: 'green-demo', sequence: deleteSeq });
    assert.equal(del.status, 0, JSON.stringify(del.output));
    assert.equal(del.output.state, 'done');
    assert.equal((await page(bh('green-demo'))).status, 404);
    // A delayed update of the deleted branch changes nothing.
    assert.equal(script(BRANCH_SCRIPT, { action: 'update', branch: 'green-demo', revision: cds.green2Rev, sequence: deleteSeq - 1 }).output.state, 'superseded');
    // The branch is pushed again; a delete that completes late is refused.
    const lateDeleteSeq = next();
    git(work, 'push', '-q', 'origin', 'green-demo');
    const revived = script(BRANCH_SCRIPT, { action: 'update', branch: 'green-demo', revision: cds.green2Rev, sequence: next() });
    assert.equal(revived.status, 0, JSON.stringify(revived.output));
    assert.equal(revived.output.state, 'done');
    const late = script(BRANCH_SCRIPT, { action: 'delete', branch: 'green-demo', sequence: lateDeleteSeq });
    assert.equal(late.output.state, 'superseded');
    assert.equal((await page(bh('green-demo'))).status, 200);
  });

  // Code rollout through preview: with codeRelease manual a main push rebuilds every page in preview; only a release changes live.
  const release = (record) => cli('migration', 'commit', '--expect', record.expect, '--json');

  test('a simulated main merge prepares exactly its commit in preview; live is untouched until the release', { skip: PROD.skip }, async () => {
    git(work, 'checkout', '-q', 'main');
    git(work, 'merge', '-q', '--ff-only', 'origin/berry-demo');
    git(work, 'push', '-q', 'origin', 'main');
    const mainSha = git(remote, 'rev-parse', 'refs/heads/main');
    assert.equal(mainSha, berrySha);
    const before = await livePage();
    const deployed = script(PROD_SCRIPT, { action: 'deploy', revision: mainSha, sequence: next() });
    assert.equal(deployed.status, 0, JSON.stringify(deployed.output));
    const record = deployed.output;
    assert.equal(record.result, 'prepared');
    assert.equal(record.liveChanged, false);
    assert.equal(record.mainCommit, mainSha);
    assert.equal(record.codeRelease, cds.berry, 'same commit, same immutable release as its branch preview');
    assert.equal(record.expect, `${record.previewRelease}@${cds.berry}`);
    assert.equal((await livePage()).text, before.text, 'live unchanged by a deploy');
    const plain = await page(`preview.${DOMAIN}`);
    assert.deepEqual(codeIdsIn(plain.text), [cds.berry], 'the preview shows the new code');
    const status = cli('site', 'status', '--json').json;
    assert.equal(status.codeRollout.pending.codeRelease, cds.berry);
    assert.equal(status.codeRollout.pending.sourceRevision, `git:${mainSha}`);

    cds.previous = status.live.code_release;
    const released = release(record);
    assert.equal(released.status, 0, released.stdout + released.stderr);
    assert.equal(released.json.state, 'done');
    assert.equal(released.json.delivery.state, 'done');
    const live = await livePage();
    assert.deepEqual(codeIdsIn(live.text), [cds.berry]);
    // Open question for the owner (design note): a rebuild reads the current sources, so an edit of a live
    // page that waited in preview goes live with the release.
    assert.match(live.text, /Unpublished preview draft/);
    assert.equal(cli('site', 'status', '--json').json.codeRollout.pending, null);
    cds.mainSha = mainSha;
  });

  test('stale runs and incompatible code leave live unchanged', { skip: PROD.skip }, async () => {
    const liveNow = (await livePage()).text;
    // A run of an older main commit: superseded by the tip check.
    const older = git(remote, 'rev-parse', 'refs/heads/main~1');
    assert.equal(script(PROD_SCRIPT, { action: 'deploy', revision: older, sequence: seq.n - 1 }).output.result, 'superseded');
    // Main gets a commit whose code drops a component the live content uses.
    const broken = push('main', () => {
      const file = path.join(work, 'components/components.json');
      const descriptor = JSON.parse(readFileSync(file, 'utf8'));
      delete descriptor.components[usedComponent];
      writeFileSync(file, JSON.stringify(descriptor, null, 2));
      rmSync(path.join(work, 'components', usedComponent), { recursive: true, force: true });
    }, `drop ${usedComponent}`);
    // Every engine component is a built-in schema, so code that drops one is
    // refused already by `code prepare` (CODE_RELEASE_INVALID); a rebuild the
    // code cannot do is refused by `migration prepare` (test/deploy/forced-commands.test.js).
    const refused = script(PROD_SCRIPT, { action: 'deploy', revision: broken, sequence: next() });
    assert.equal(refused.status, 1, JSON.stringify(refused.output));
    assert.equal(refused.output.result, 'failed');
    assert.ok(['CODE_RELEASE_INVALID', 'INCOMPATIBLE_HTML_CONTRACT', 'PUBLISH_CONTENT_INVALID'].includes(refused.output.code), refused.output.code);
    assert.match(refused.output.message, /Live (and preview )?(is|are) unchanged/);
    assert.equal((await livePage()).text, liveNow, 'live unchanged');
    // Restore the component on main (a fix merge).
    git(work, 'revert', '--no-edit', 'HEAD');
    git(work, 'push', '-q', 'origin', 'main');
  });

  test('a release while the cache fails is not delivered until recovered; rollback goes one step back, code and pages', { skip: PROD.skip }, async () => {
    const fixSha = push('main', appendCss('a fix after the revert'), 'fix');
    const before = cli('site', 'status', '--json').json.live.site_release;
    const prepared = script(PROD_SCRIPT, { action: 'deploy', revision: fixSha, sequence: next() });
    assert.equal(prepared.output.result, 'prepared', JSON.stringify(prepared.output));
    const fixCd = prepared.output.codeRelease;
    assert.notEqual(fixCd, cds.berry);

    cache.fail(true);
    const released = release(prepared.output);
    assert.equal(released.status, 3, 'committed, cache refresh still pending: exit 3');
    assert.equal(released.json.delivery.state, 'pending');
    assert.deepEqual(codeIdsIn((await livePage()).text), [fixCd]);
    cache.fail(false);
    const recovered = cli('operation', 'recover', '--wait', '--wait-timeout', '5', '--json');
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);

    const again = release(prepared.output);
    assert.equal(again.status, 1, 'the reviewed pair is not released twice');

    const liveNow = cli('site', 'status', '--json').json.live.site_release;
    assert.equal(script(PROD_SCRIPT, { action: 'rollback', to: 'previous' }).output.result, 'refused', 'the caller names the live release it saw');
    const rolled = script(PROD_SCRIPT, { action: 'rollback', to: 'previous', expect: liveNow });
    assert.equal(rolled.status, 0, JSON.stringify(rolled.output));
    assert.equal(rolled.output.result, 'committed');
    assert.equal(rolled.output.siteRelease, before);
    assert.equal(rolled.output.delivered, true);
    assert.deepEqual(codeIdsIn((await livePage()).text), [cds.berry]);
    // A re-run of the same rollback request never rolls forward again.
    const rolledLive = cli('site', 'status', '--json').json;
    assert.equal(rolledLive.codeRollout.liveIsRollback, true);
    assert.equal(rolledLive.codeRollout.rollbackTo, null, 'no implicit step back from a rollback');
    const rerun = script(PROD_SCRIPT, { action: 'rollback', to: 'previous', expect: rolledLive.live.site_release });
    assert.equal(rerun.output.result, 'refused', JSON.stringify(rerun.output));
    // `release rollback` through the real CLI while the cache fails: committed, exit 3, delivery pending.
    cache.fail(true);
    const forward = cli('release', 'rollback', released.json.siteRelease, '--expect', rolledLive.live.site_release, '--yes', '--json');
    assert.equal(forward.status, 3, forward.stdout + forward.stderr);
    assert.equal(forward.json.delivery.state, 'pending');
    cache.fail(false);
    assert.equal(cli('operation', 'recover', '--wait', '--wait-timeout', '5', '--json').status, 0);
    // Until the refresh went through, visitors may still get the cached previous version.
    assert.deepEqual(codeIdsIn((await livePage()).text), [fixCd]);
    // The same, when this state database did not make the rollback: the live release itself says so.
    rmSync(path.join(dir, 'state'), { recursive: true, force: true });
    const fresh = cli('site', 'status', '--json').json;
    assert.equal(fresh.codeRollout.liveIsRollback, true, JSON.stringify(fresh.codeRollout));
    assert.equal(fresh.codeRollout.rollbackTo, null);
    assert.deepEqual(codeIdsIn((await livePage()).text), [fixCd], 'live is the release rolled forward to');
    assert.ok(cache.bans() > 0, 'the cache was purged');
  });

  test('codeRelease auto: a main merge is released by the deploy itself after its checks, exactly its own prepare', { skip: PROD.skip }, async () => {
    const file = path.join(dir, 'foliwake.config.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    delete config.sites[0].codeRelease; // absent = auto
    writeFileSync(file, JSON.stringify(config, null, 2));
    // The test before removed this state database: bind the bucket to the new one first.
    const adopted = cli('site', 'adopt', '--json');
    assert.equal(adopted.status, 0, adopted.stdout + adopted.stderr);
    const sha = push('main', appendCss('released automatically'), 'auto release');
    const before = cli('site', 'status', '--json').json;
    const deployed = script(PROD_SCRIPT, { action: 'deploy', revision: sha, sequence: next() });
    assert.equal(deployed.status, 0, JSON.stringify(deployed.output));
    assert.equal(deployed.output.result, 'released', JSON.stringify(deployed.output));
    assert.equal(deployed.output.liveChanged, true);
    assert.equal(deployed.output.delivered, true);
    assert.equal(deployed.output.previousSiteRelease, before.live.site_release);
    assert.ok(deployed.output.gates.every((g) => g.ok), JSON.stringify(deployed.output.gates));
    assert.deepEqual(codeIdsIn((await livePage()).text), [deployed.output.codeRelease]);
    const after = cli('site', 'status', '--json').json;
    assert.equal(after.live.site_release, deployed.output.siteRelease);
    assert.equal(after.live.source_revision, `git:${sha}`);
    assert.equal(after.codeRollout.pending, null);
    assert.equal(after.codeRollout.lastDeploy.result, 'released');
  });
});
