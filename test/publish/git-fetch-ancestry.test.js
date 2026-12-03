// A commit CI names is released only when it is on the branch it may come from (src/core/code/fetch-revision.ts).
// A repository host serves more commits than its branches hold: on GitHub, any commit of a fork in the same network
// is fetchable through the parent's URL, and a force-pushed-away commit stays fetchable for a while. Here such
// commits sit on refs no branch reaches (`refs/fork/…`) of a bare repository served over Git's plain HTTP protocol
// on loopback, so a fetch by SHA finds them exactly as it would on the host.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { ensureRevision } from '../../dist/core/code/fetch-revision.js';
import { hasCommit } from '../../dist/publish/git-fetch.js';

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

/** The static files of `root`: Git's "dumb" HTTP protocol, enough for a fetch by SHA. */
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

/** One empty commit on `branch` (created from `from` when given); its SHA. */
function commitOn(source, branch, message, from) {
  git(source, 'checkout', '-q', ...(from ? ['-b', branch, from] : [branch]));
  git(source, 'commit', '-q', '--allow-empty', '-m', message);
  return git(source, 'rev-parse', 'HEAD');
}

/** The repository the host serves: main, release, feature, builds/feature, and commits only a fork's ref holds. */
function makeSource(source) {
  execFileSync('git', ['init', '-q', '-b', 'main', source]);
  git(source, 'commit', '-q', '--allow-empty', '-m', 'first');
  const shas = { first: git(source, 'rev-parse', 'HEAD') };
  shas.main = commitOn(source, 'main', 'on main');
  shas.release = commitOn(source, 'release', 'built release', shas.main);
  shas.feature = commitOn(source, 'feature', 'on feature', shas.main);
  shas.build = commitOn(source, 'builds/feature', 'built feature', shas.feature);
  shas.fork = commitOn(source, 'fork-main', 'attacker code from a fork', shas.main);
  shas.forkOfFeature = commitOn(source, 'fork-feature', 'attacker code on top of feature', shas.feature);
  git(source, 'checkout', '-q', 'main');
  shas.mainAfter = commitOn(source, 'main', 'main moved on');
  // A fork's commits are reachable through the parent only by SHA, never from one of its branches.
  for (const name of ['fork-main', 'fork-feature']) {
    git(source, 'update-ref', `refs/fork/${name}`, name);
    git(source, 'branch', '-q', '-D', name);
  }
  return shas;
}

describe('a commit CI names must be on the branch it is released from', () => {
  let dir;
  let server;
  let url;
  let shas;
  let checkoutCount = 0;

  before(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-git-ancestry-'));
    const source = path.join(dir, 'source');
    shas = makeSource(source);
    const bare = path.join(dir, 'site.git');
    execFileSync('git', ['clone', '-q', '--bare', '--mirror', source, bare]);
    git(bare, 'update-server-info');
    server = staticServer(dir);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/site.git`;
  });
  after(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A fresh server checkout holding only the first commit, and a runtime whose site has `code`. */
  function serverSite(code = {}) {
    const checkout = path.join(dir, `checkout-${++checkoutCount}`);
    execFileSync('git', ['init', '-q', checkout]);
    git(checkout, 'fetch', '-q', path.join(dir, 'source'), shas.first);
    const settings = {
      codeRoot: checkout,
      repository: url,
      defaultBranch: 'main',
      missingCredentials: [],
      configFile: 'x',
    };
    const runtime = {
      siteSettings: async (id) => ({ id, ...settings, ...code }),
      credentials: { resolve: async () => null },
    };
    return { checkout, runtime, site: { id: 'mysite', privateValues: { words: [] } } };
  }

  const refusedOffBranch = (error) => {
    assert.equal(error.coreError?.code, 'CODE_REVISION_NOT_ON_BRANCH');
    assert.equal(error.coreError.category, 'refused');
    return true;
  };

  test('code deploy: the tip of the default branch and an older commit of it are fetched', async () => {
    const { checkout, runtime, site } = serverSite();
    await ensureRevision(runtime, site, shas.mainAfter, { deploy: true });
    assert.equal(await hasCommit(checkout, shas.mainAfter), true);
    await ensureRevision(runtime, site, shas.main, { deploy: true });
  });

  test('code deploy: a fork commit the host serves by SHA is refused and never enters the checkout', async () => {
    const { checkout, runtime, site } = serverSite();
    await assert.rejects(ensureRevision(runtime, site, shas.fork, { deploy: true }), refusedOffBranch);
    assert.equal(await hasCommit(checkout, shas.fork), false);
  });

  test('code deploy: a commit only on another branch is refused, also when the checkout has it already', async () => {
    const { checkout, runtime, site } = serverSite();
    await assert.rejects(ensureRevision(runtime, site, shas.feature, { deploy: true }), refusedOffBranch);
    git(checkout, 'fetch', '-q', path.join(dir, 'source'), shas.fork);
    await assert.rejects(ensureRevision(runtime, site, shas.fork, { deploy: true }), refusedOffBranch);
  });

  test('code deploy: a site whose built code lives on another branch names it (code.deployBranch)', async () => {
    const { runtime, site } = serverSite({ deployBranch: 'release' });
    await ensureRevision(runtime, site, shas.release, { deploy: true });
    await assert.rejects(ensureRevision(runtime, site, shas.mainAfter, { deploy: true }), refusedOffBranch);
  });

  test('branch update: a commit of the named branch is fetched; one of another branch or a fork is refused', async () => {
    const { checkout, runtime, site } = serverSite();
    await ensureRevision(runtime, site, shas.feature, { branch: 'feature' });
    assert.equal(await hasCommit(checkout, shas.feature), true);
    await assert.rejects(ensureRevision(runtime, site, shas.mainAfter, { branch: 'feature' }), refusedOffBranch);
    await assert.rejects(ensureRevision(runtime, site, shas.forkOfFeature, { branch: 'feature' }), refusedOffBranch);
    await assert.rejects(ensureRevision(runtime, site, shas.feature, { branch: 'no-such-branch' }), refusedOffBranch);
  });

  test('branch update: a built site also takes the build branch of that branch (code.buildPrefix)', async () => {
    const plain = serverSite();
    await assert.rejects(
      ensureRevision(plain.runtime, plain.site, shas.build, { branch: 'feature' }),
      refusedOffBranch,
    );
    const built = serverSite({ buildPrefix: 'builds/' });
    await ensureRevision(built.runtime, built.site, shas.build, { branch: 'feature' });
    await ensureRevision(built.runtime, built.site, shas.feature, { branch: 'feature' });
    await assert.rejects(ensureRevision(built.runtime, built.site, shas.build, { branch: 'other' }), refusedOffBranch);
  });

  /** A server checkout that already holds both fork commits, fetched there by an earlier engine. */
  function poisonedSite(code) {
    const served = serverSite(code);
    git(served.checkout, 'fetch', '-q', path.join(dir, 'source'), shas.fork, shas.forkOfFeature);
    return served;
  }

  test('a short SHA of a fork commit the checkout already holds is refused', async () => {
    const { runtime, site } = poisonedSite();
    await assert.rejects(ensureRevision(runtime, site, shas.fork.slice(0, 10), { deploy: true }), refusedOffBranch);
    const short = shas.forkOfFeature.slice(0, 7);
    await assert.rejects(ensureRevision(runtime, site, short, { branch: 'feature' }), refusedOffBranch);
  });

  test('a branch name other than the allowed branch, or another revision form, is refused', async () => {
    const { checkout, runtime, site } = poisonedSite({ buildPrefix: 'builds/' });
    git(checkout, 'branch', 'feature', shas.forkOfFeature);
    for (const rev of ['feature', 'release', 'HEAD', `${shas.mainAfter}~1`, 'refs/heads/main', 'origin/main']) {
      await assert.rejects(ensureRevision(runtime, site, rev, { deploy: true }), refusedOffBranch, rev);
    }
    for (const rev of ['main', 'builds/other', 'fork-feature', 'refs/fork/fork-feature']) {
      await assert.rejects(ensureRevision(runtime, site, rev, { branch: 'feature' }), refusedOffBranch, rev);
    }
  });

  test('the allowed branch by name is its tip in the repository, never a local ref of the checkout', async () => {
    const { checkout, runtime, site } = poisonedSite({ buildPrefix: 'builds/' });
    git(checkout, 'branch', 'main', shas.fork);
    git(checkout, 'branch', 'feature', shas.forkOfFeature);
    assert.equal(await ensureRevision(runtime, site, 'main', { deploy: true }), shas.mainAfter);
    assert.equal(await ensureRevision(runtime, site, 'feature', { branch: 'feature' }), shas.feature);
    assert.equal(await ensureRevision(runtime, site, 'builds/feature', { branch: 'feature' }), shas.build);
  });

  test('a legitimate short SHA resolves to the full SHA of that commit', async () => {
    const { runtime, site } = poisonedSite();
    assert.equal(await ensureRevision(runtime, site, shas.main.slice(0, 8), { deploy: true }), shas.main);
    assert.equal(await ensureRevision(runtime, site, shas.feature.slice(0, 12), { branch: 'feature' }), shas.feature);
    assert.equal(await ensureRevision(runtime, site, shas.mainAfter, { deploy: true }), shas.mainAfter);
  });
});
