// The multi-site demo, automated with
// the real CLI: two configured sites A and B, each with its own frontend Git
// repository, content directory, bucket and state, both with /help and `main`.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { branchLabel } from '@foliwake/release-formats/branches';
import { deleteTestBucket } from '../store/helpers.js';
import { PROJECT_ROOT } from '../integration/helpers.js';
import { SKIP_STORE } from './helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const run = promisify(execFile);

function get(port, pathname, host) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      })
      .on('error', reject);
  });
}
const codeIdOf = (html) => /\/code\/(cd_[0-9a-f]{64})\//.exec(html)?.[1];

/**
 * The static files of `root`: Git's "dumb" HTTP protocol. Site A's repository is served from here on loopback
 * (the only host plain HTTP is fetched from), so `--rev` checks the commit against the branch tips of a real
 * repository instead of contacting a public host.
 */
function staticServer(root) {
  return http.createServer((req, res) => {
    const file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    try {
      if (!statSync(file).isFile()) throw new Error('not a file');
      res.writeHead(200);
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
}

describe('multi-site demo: two sites', { skip: SKIP_STORE }, () => {
  let dir;
  let configFile;
  let server;
  let ports;
  let repoServer;
  let repoBase;
  const repoUrl = (name) => `${repoBase}/example/${name}.git`;
  const bareA = () => path.join(dir, 'repos', 'example', 'site-a.git');
  const buckets = {};
  const env = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '50', NODE_NO_WARNINGS: '1' };
  for (const name of Object.keys(env)) if (/^FOLIWAKE_(S3_BUCKET|STATE_DIR|DB|CONFIG)$/.test(name)) delete env[name];

  async function cli(...args) {
    try {
      const { stdout, stderr } = await run(process.execPath, [CLI, ...args, '--config', configFile], { cwd: os.tmpdir(), env });
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
    }
  }
  async function json(...args) {
    const result = await cli(...args, '--json');
    assert.equal(result.code, 0, `${args.join(' ')}:\n${result.stdout}${result.stderr}`);
    return JSON.parse(result.stdout);
  }
  const git = (site, ...args) => run('git', args, { cwd: path.join(dir, `${site}-frontend`) }).then((r) => r.stdout.trim());
  /** Pushes `branch` of A's checkout to the repository the loopback server serves. */
  async function pushA(branch) {
    await git('a', 'push', '-q', bareA(), `${branch}:${branch}`);
    await run('git', ['update-server-info'], { cwd: bareA() });
  }

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-4m-'));
    await mkdir(path.dirname(bareA()), { recursive: true });
    await run('git', ['init', '-q', '--bare', bareA()]);
    repoServer = staticServer(path.join(dir, 'repos'));
    await new Promise((resolve) => repoServer.listen(0, '127.0.0.1', resolve));
    repoBase = `http://127.0.0.1:${repoServer.address().port}`;
    const sites = [];
    for (const id of ['a', 'b']) {
      const code = path.join(dir, `${id}-frontend`);
      const content = path.join(dir, `${id}-content`);
      for (const part of ['components', 'scripts', 'styles']) await cp(path.join(PROJECT_ROOT, part), path.join(code, part), { recursive: true });
      await cp(path.join(PROJECT_ROOT, 'content'), content, { recursive: true });
      await writeFile(path.join(content, 'help.md'), (await readFile(path.join(content, 'help.md'), 'utf8')).replace('We are here to help', `Site ${id.toUpperCase()} help`));
      await git(id, 'init', '-q', '-b', 'main');
      for (const args of [['config', 'user.name', 'Demo'], ['config', 'user.email', 'demo@example.invalid'], ['config', 'commit.gpgsign', 'false']]) await git(id, ...args);
      if (id === 'a') await git(id, 'remote', 'add', 'origin', repoUrl('site-a'));
      await git(id, 'add', '-A');
      await git(id, 'commit', '-q', '-m', 'Frontend');
      if (id === 'a') await pushA('main');
      buckets[id] = `foliwake-test-4m-${id}-${randomBytes(3).toString('hex')}`;
      sites.push({
        id,
        code: { root: `./${id}-frontend`, repository: id === 'a' ? repoUrl('site-a') : null },
        sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./${id}-content` } }],
        storage: { endpoint: 'http://127.0.0.1:8333', bucket: buckets[id] },
        stateDir: `./state/${id}`,
        liveHosts: [`${id}.localhost`],
        previewBaseHost: `preview.${id}.localhost`,
      });
    }
    configFile = path.join(dir, 'foliwake.config.json');
    await writeFile(configFile, JSON.stringify({ version: 1, sites }, null, 2));
  });

  after(async () => {
    if (server) await new Promise((resolve) => { server.once('exit', resolve); server.kill('SIGTERM'); });
    if (repoServer) await new Promise((resolve) => repoServer.close(resolve));
    for (const bucket of Object.values(buckets)) {
      await deleteTestBucket({ endpoint: 'http://127.0.0.1:8333', bucket, region: 'us-east-1', accessKeyId: 'foliwake-local-access', secretAccessKey: 'foliwake-local-secret-not-for-production' }).catch(() => {});
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test('1. selection is explicit; configuration resolves from any directory; mismatches fail before writes', async () => {
    const list = await json('site', 'list');
    assert.deepEqual(list.sites.map((s) => [s.id, s.repository]), [['a', repoUrl('site-a')], ['b', 'local-only']]);
    for (const site of list.sites) assert.match(site.binding, /^none/);
    const ambiguous = await cli('code', 'prepare');
    assert.equal(ambiguous.code, 2, 'a missing --site is a command-line error (exit 2), as for every core command');
    assert.match(ambiguous.stderr, /2 sites are configured; choose one with --site/);

    await git('a', 'remote', 'set-url', 'origin', repoUrl('someone-else'));
    const mismatch = await cli('code', 'prepare', '--site', 'a');
    assert.notEqual(mismatch.code, 0);
    assert.match(mismatch.stdout + mismatch.stderr, /CODE_REPOSITORY_MISMATCH/);
    assert.match((await json('site', 'list')).sites[0].binding, /^none/, 'nothing was written for A');
    await git('a', 'remote', 'set-url', 'origin', repoUrl('site-a'));
  });

  test('2. each site initializes into its own bucket and state', async () => {
    for (const id of ['a', 'b']) {
      const init = await json('code', 'prepare', '--site', id);
      assert.equal(init.result.state, 'done', JSON.stringify(init));
    }
    const status = await json('site', 'status', '--site', 'a');
    assert.equal(status.site, 'a');
    assert.equal(status.live.source_repository?.identity, '127.0.0.1/example/site-a');
    const list = await json('site', 'list');
    assert.deepEqual(list.sites.map((s) => s.binding), ['a', 'b']);
  });

  test('3. publishing A leaves B as a draft; previewing A leaves both live sites and B preview unchanged', async () => {
    server = spawn(process.execPath, [CLI, 'serve', 'all', '--live-port', '0', '--preview-port', '0', '--config', configFile], { cwd: os.tmpdir(), env });
    ports = await new Promise((resolve, reject) => {
      let out = '';
      server.stdout.on('data', (chunk) => {
        out += chunk;
        const live = /^Live\s+a\s+http:\/\/a\.localhost:(\d+)\//m.exec(out);
        const preview = /^Preview\s+a\s+http:\/\/preview\.a\.localhost:(\d+)\//m.exec(out);
        if (live && preview) resolve({ live: Number(live[1]), preview: Number(preview[1]) });
      });
      server.on('exit', (code) => reject(new Error(`serve exited ${code}: ${out}`)));
    });
    assert.equal((await json('publish', 'help', 'home', '--site', 'a', '--wait')).state, 'done');
    assert.match((await get(ports.live, '/help', 'a.localhost')).body, /Site A help/);
    assert.equal((await get(ports.live, '/help', 'b.localhost')).status, 404, 'B is not published yet');

    assert.equal((await json('publish', 'help', 'home', '--site', 'b', '--wait')).state, 'done');
    const liveB = await get(ports.live, '/help', 'b.localhost');
    assert.match(liveB.body, /Site B help/);

    for (const id of ['a', 'b']) {
      assert.equal((await json('branch', 'bootstrap', '--site', id)).result.state, 'done');
      assert.equal((await json('preview', '--site', id)).state, 'done');
    }
    const previewBBefore = (await get(ports.preview, '/help', 'preview.b.localhost')).body;
    await writeFile(path.join(dir, 'a-content', 'help.md'), (await readFile(path.join(dir, 'a-content', 'help.md'), 'utf8')).replace('Site A help', 'Site A help, draft 2'));
    assert.equal((await json('preview', 'help', '--site', 'a')).state, 'done');
    assert.match((await get(ports.preview, '/help', 'preview.a.localhost')).body, /Site A help, draft 2/);
    assert.doesNotMatch((await get(ports.live, '/help', 'a.localhost')).body, /draft 2/);
    assert.equal((await get(ports.live, '/help', 'b.localhost')).body, liveB.body);
    assert.equal((await get(ports.preview, '/help', 'preview.b.localhost')).body, previewBBefore);
  });

  test('4. A feature branch and A code promotion/rollback leave every B pointer unchanged', async () => {
    const liveBBefore = await get(ports.live, '/help', 'b.localhost');
    const statusBBefore = await json('site', 'status', '--site', 'b');
    const codeA = codeIdOf((await get(ports.live, '/help', 'a.localhost')).body);

    await git('a', 'checkout', '-q', '-b', 'feature/x');
    await writeFile(path.join(dir, 'a-frontend', 'components/hero/hero.css'), `${await readFile(path.join(dir, 'a-frontend', 'components/hero/hero.css'), 'utf8')}\n.hero { outline: 3px solid; }\n`);
    await git('a', 'commit', '-qam', 'A feature');
    await pushA('feature/x');
    await git('a', 'checkout', '-q', '-');
    const updated = (await json('branch', 'update', 'feature/x', '--rev', 'feature/x', '--site', 'a', '--expect', 'none')).result;
    assert.equal(updated.state, 'done');
    const codeB = updated.codeRelease;
    const featureHost = `${branchLabel('feature/x')}.preview.a.localhost`;
    assert.equal(codeIdOf((await get(ports.preview, '/help', featureHost)).body), codeB);
    assert.equal(codeIdOf((await get(ports.preview, '/help', 'preview.a.localhost')).body), codeA, 'A main preview keeps A code');
    assert.equal((await get(ports.preview, '/help', `${branchLabel('feature/x')}.preview.b.localhost`)).status, 404, 'B has no feature/x');

    assert.equal((await json('code', 'release', codeB, '--site', 'a', '--latest-live')).result.state, 'done');
    assert.equal(codeIdOf((await get(ports.live, '/help', 'a.localhost')).body), codeB);
    assert.equal((await json('code', 'rollback', codeA, '--site', 'a', '--latest-live', '--yes')).result.state, 'done');
    assert.equal(codeIdOf((await get(ports.live, '/help', 'a.localhost')).body), codeA);

    const statusBAfter = await json('site', 'status', '--site', 'b');
    assert.deepEqual(statusBAfter.live, statusBBefore.live, 'B live pointer unchanged');
    assert.equal((await get(ports.live, '/help', 'b.localhost')).body, liveBBefore.body);
  });

  test('5. unknown hosts, preview hosts on live and cross-site asset URLs fail safely', async () => {
    const unknown = await get(ports.live, '/help', 'c.localhost');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers['cache-control'], 'no-store');
    assert.equal((await get(ports.live, '/help', 'preview.a.localhost')).status, 404);
    assert.equal((await get(ports.live, '/help', '127.0.0.1')).status, 404, 'no default site in multisite mode');
    const featureCss = /href="(\/code\/cd_[0-9a-f]{64}\/[^"]+)"/.exec((await get(ports.preview, '/help', `${branchLabel('feature/x')}.preview.a.localhost`)).body)[1];
    assert.equal((await get(ports.live, featureCss, 'b.localhost')).status, 404, 'A code is not public on B');
  });
});
