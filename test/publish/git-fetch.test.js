// A commit CI names, fetched into a server's checkout from the site's repository (src/publish/git-fetch.ts,
// src/core/code/fetch-revision.ts). The repository is a bare one served over Git's plain HTTP protocol on
// loopback by a small Node server that asks for the token as GitHub does (Basic x-access-token:<token>).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { codeTokenName, ensureRevision } from '../../dist/core/code/fetch-revision.js';
import { fetchCommit, fetchUrlOf, hasCommit } from '../../dist/publish/git-fetch.js';

const TOKEN = 'test-read-token-not-a-real-one';
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();

/** Static files of `root`, only with the token as GitHub takes it; every Authorization seen is kept. */
function repositoryServer(root, seen) {
  const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
  return http.createServer((req, res) => {
    seen.push(req.headers.authorization ?? null);
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      return res.end();
    }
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

describe('fetching a commit CI names from the site repository', () => {
  let dir;
  let server;
  let url;
  let checkout;
  let newSha;
  const seen = [];

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-git-fetch-'));
    const source = path.join(dir, 'source');
    execFileSync('git', ['init', '-q', '-b', 'main', source]);
    git(source, 'commit', '-q', '--allow-empty', '-m', 'first');
    checkout = path.join(dir, 'checkout');
    execFileSync('git', ['clone', '-q', source, checkout]);
    git(source, 'commit', '-q', '--allow-empty', '-m', 'second, made by CI');
    newSha = git(source, 'rev-parse', 'HEAD');
    execFileSync('git', ['clone', '-q', '--bare', source, path.join(dir, 'site.git')]);
    git(path.join(dir, 'site.git'), 'update-server-info');
    server = repositoryServer(dir, seen);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/site.git`;
  });
  after(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('which repository addresses can be fetched', () => {
    assert.equal(fetchUrlOf('https://github.com/acme/site'), 'https://github.com/acme/site');
    assert.equal(fetchUrlOf('git@github.com:acme/site.git'), 'https://github.com/acme/site.git');
    assert.equal(fetchUrlOf('ssh://git@github.com/acme/site.git'), 'https://github.com/acme/site.git');
    assert.equal(fetchUrlOf('http://127.0.0.1:9000/site.git'), 'http://127.0.0.1:9000/site.git');
    for (const refused of ['http://example.com/site.git', 'file:///srv/site.git', 'https://user:pw@github.com/a/b', 'ext::sh']) {
      assert.equal(fetchUrlOf(refused), null, refused);
    }
  });

  test('without the token: refused, nothing fetched, the token never appears', async () => {
    assert.equal(await hasCommit(checkout, newSha), false);
    await assert.rejects(fetchCommit({ cwd: checkout, repository: url, sha: newSha, token: null }), (error) => {
      assert.equal(error.code, 'CODE_FETCH_FAILED');
      return true;
    });
    const wrong = fetchCommit({ cwd: checkout, repository: url, sha: newSha, token: 'wrong-token' });
    await assert.rejects(wrong, (error) => error.code === 'CODE_FETCH_FAILED' && !error.message.includes('wrong-token'));
    assert.equal(await hasCommit(checkout, newSha), false);
  });

  test('with the token: exactly that commit arrives; branches and remotes are unchanged', async () => {
    const branches = git(checkout, 'for-each-ref');
    await fetchCommit({ cwd: checkout, repository: url, sha: newSha, token: TOKEN });
    assert.equal(await hasCommit(checkout, newSha), true);
    assert.equal(git(checkout, 'for-each-ref'), branches, 'no ref was written');
    assert.ok(seen.includes(`Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`));
  });

  test('a short or unknown commit is refused', async () => {
    await assert.rejects(fetchCommit({ cwd: checkout, repository: url, sha: 'abc', token: TOKEN }), { code: 'PUBLISH_BAD_REQUEST' });
    const unknown = 'f'.repeat(40);
    await assert.rejects(fetchCommit({ cwd: checkout, repository: url, sha: unknown, token: TOKEN }), { code: 'CODE_FETCH_FAILED' });
  });

  test('core: the token is <SITE>__CODE_TOKEN from the credential resolver; a local-only site fetches nothing', async () => {
    assert.equal(codeTokenName('my-site'), 'MY_SITE__CODE_TOKEN');
    const fresh = path.join(dir, 'fresh');
    execFileSync('git', ['init', '-q', fresh]);
    git(fresh, 'fetch', '-q', path.join(dir, 'source'), git(path.join(dir, 'source'), 'rev-parse', 'HEAD~1'));
    const asked = [];
    const runtime = (repository) => ({
      siteSettings: async (id) => ({ id, codeRoot: fresh, repository, missingCredentials: [], configFile: 'x' }),
      credentials: { resolve: async (ref) => (asked.push(ref), ref.name === 'MYSITE__CODE_TOKEN' ? TOKEN : null) },
    });
    const site = { id: 'mysite', privateValues: { words: [] } };
    const deploy = { deploy: true };
    await ensureRevision(runtime(null), site, newSha, deploy);
    assert.equal(await hasCommit(fresh, newSha), false, 'local-only: nothing fetched');
    await ensureRevision(runtime(url), site, newSha, deploy);
    assert.equal(await hasCommit(fresh, newSha), true);
    assert.deepEqual(asked, [{ site: 'mysite', name: 'MYSITE__CODE_TOKEN' }]);
    // A commit already there is still checked against its branch (git-fetch-ancestry.test.js): the token is used again.
    await ensureRevision(runtime(url), site, newSha, deploy);
    assert.equal(asked.length, 2);
  });
});
