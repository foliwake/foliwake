// A server's checkout of a site's code stays about as large as the repository, however many commits are released
// (src/publish/git-kept.ts, src/publish/git-clean.ts), and everything a release needs still works afterwards.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

import { branchUpdateHandler } from '../../dist/core/branches/write-handlers.js';
import { withCheckout } from '../../dist/core/code/checkout.js';
import { ensureRevision } from '../../dist/core/code/fetch-revision.js';
import { captureRevision } from '../../dist/publish/git.js';
import { cleanCheckout, needsCleaning } from '../../dist/publish/git-clean.js';
import { fetchCommit, hasCommit } from '../../dist/publish/git-fetch.js';
import { KEPT_COMMITS, keepCommits } from '../../dist/publish/git-kept.js';
import { startGitServer } from './smart-git-server.js';

/** The new files of one commit. */
const FILES = 20;
const DEPLOY = { deploy: true };
const KEPT = 'refs/foliwake/fetched/';

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const packFolder = (repository) => path.join(repository, '.git', 'objects', 'pack');

/** The bytes of all objects, in packs and beside them. */
function objectBytes(repository) {
  const folder = path.join(repository, '.git', 'objects');
  const files = readdirSync(folder, { recursive: true }).map((name) => statSync(path.join(folder, name)));
  return files.filter((info) => info.isFile()).reduce((sum, info) => sum + info.size, 0);
}

const keptShas = (checkout) =>
  git(checkout, 'for-each-ref', '--format=%(objectname)', KEPT).split('\n').filter(Boolean);

const refusedOffBranch = (error) => {
  assert.equal(error.coreError?.code, 'CODE_REVISION_NOT_ON_BRANCH');
  return true;
};

describe('the size of a server checkout', () => {
  let root;
  let server;
  let dir;
  let source;
  let checkout;
  let runtime;
  let commits;
  const site = { id: 'mysite', privateValues: { words: [] } };

  before(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-checkout-size-'));
    server = await startGitServer(root);
  });
  after(() => {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(root, 'case-'));
    source = path.join(dir, 'source');
    checkout = path.join(dir, 'checkout');
    commits = 0;
    execFileSync('git', ['init', '-q', '-b', 'main', source]);
    commit();
    execFileSync('git', ['clone', '-q', '--no-local', source, checkout]);
    const repository = `${server.url}/${path.basename(dir)}/source`;
    git(checkout, 'remote', 'set-url', 'origin', repository);
    const settings = { codeRoot: checkout, repository, defaultBranch: 'main', missingCredentials: [], configFile: 'x' };
    runtime = {
      siteSettings: async (id) => ({ id, ...settings }),
      credentials: { resolve: async () => null },
      logDetail: (text) => assert.fail(text),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A commit of new files, 80 KB that Git cannot make much smaller; its SHA. */
  function commit() {
    commits += 1;
    const folder = path.join(source, 'components', `block-${commits}`);
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < FILES; i++)
      writeFileSync(path.join(folder, `${i}.js`), `// ${randomBytes(3000).toString('base64')}`);
    git(source, 'add', '.');
    git(source, 'commit', '-q', '-m', `commit ${commits}`);
    return git(source, 'rev-parse', 'HEAD');
  }

  /** A checkout as earlier engines left it: each commit fetched with no ref that remembers it. */
  function bloat(count) {
    const shas = [];
    for (let i = 0; i < count; i++) {
      shas.push(commit());
      // Not from the server: it answers in this process, which waits for Git here.
      git(
        checkout,
        '-c',
        'fetch.unpackLimit=1',
        'fetch',
        '-q',
        '--no-write-fetch-head',
        '--no-auto-maintenance',
        `file://${source}`,
        shas.at(-1),
      );
    }
    return shas;
  }

  const assertWhole = () => git(checkout, 'fsck', '--full', '--strict', '--no-dangling');

  test('ten releases one after the other take the room of the repository, not a multiple of it', async () => {
    for (let i = 0; i < 10; i++) {
      const sha = commit();
      assert.equal(await ensureRevision(runtime, site, sha, DEPLOY), sha);
    }
    git(source, 'gc', '-q');
    const [ours, theirs] = [objectBytes(checkout), objectBytes(source)];
    assert.ok(ours < theirs * 1.5, `the checkout has ${ours} bytes, the repository ${theirs}`);
    assertWhole();
  });

  test('only the last commits stay known, each once', async () => {
    const parent = git(source, 'rev-parse', 'HEAD');
    const tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
    const shas = Array.from({ length: KEPT_COMMITS + 5 }, (_, i) =>
      git(checkout, 'commit-tree', tree, '-p', parent, '-m', `${i}`),
    );
    for (const [i, sha] of shas.entries()) await keepCommits(checkout, [sha], 1_800_000_000_000 + i);
    assert.deepEqual(keptShas(checkout), shas.slice(5));
    await keepCommits(checkout, [shas[10], shas[10]], 1_900_000_000_000);
    const again = [...shas.slice(5).filter((sha) => sha !== shas[10]), shas[10]];
    assert.deepEqual(keptShas(checkout), again, 'one fetched again is the newest now, and nothing else went');
  });

  test('a kept commit is not an allowed one', async () => {
    git(checkout, 'commit', '-q', '--allow-empty', '-m', 'on no branch of the repository');
    const foreign = git(checkout, 'rev-parse', 'HEAD');
    await keepCommits(checkout, [foreign]);
    const [ref] = git(checkout, 'for-each-ref', '--format=%(refname)', KEPT).split('\n');
    for (const rev of [foreign, foreign.slice(0, 10), ref, ref.slice('refs/'.length)]) {
      await assert.rejects(ensureRevision(runtime, site, rev, DEPLOY), refusedOffBranch, rev);
    }
  });

  test('a forced push: the new commit is released, the one pushed away is not', async () => {
    const away = commit();
    await ensureRevision(runtime, site, away, DEPLOY);
    git(source, 'reset', '-q', '--hard', 'HEAD~1');
    const now = commit();
    assert.equal(await ensureRevision(runtime, site, now, DEPLOY), now);
    await assert.rejects(ensureRevision(runtime, site, away, DEPLOY), refusedOffBranch);
    assert.equal((await captureRevision({ cwd: checkout, rev: now })).sha, now);
  });

  test('a branch deleted since: its commit is refused as before, and a cleaning does not take it', async () => {
    git(source, 'checkout', '-q', '-b', 'feature');
    const feature = commit();
    await ensureRevision(runtime, site, feature, { branch: 'feature' });
    git(source, 'checkout', '-q', 'main');
    git(source, 'branch', '-q', '-D', 'feature');
    bloat(6);
    await cleanCheckout(checkout);
    assert.equal((await captureRevision({ cwd: checkout, rev: feature })).sha, feature);
    await assert.rejects(ensureRevision(runtime, site, feature, { branch: 'feature' }), refusedOffBranch);
  });

  test('a checkout that is large already gets small, and all its commits are still released', async () => {
    const shas = bloat(12);
    assert.equal(await needsCleaning(checkout), true);
    const before = objectBytes(checkout);
    await ensureRevision(runtime, site, shas.at(-1), DEPLOY);
    const cleaning = await cleanCheckout(checkout);
    git(source, 'gc', '-q');
    assert.ok(before > objectBytes(source) * 4, 'it was a multiple of the repository');
    assert.ok(objectBytes(checkout) < objectBytes(source) * 1.5);
    assert.ok(cleaning.bytesAfter < cleaning.bytesBefore / 4);
    assert.equal(await needsCleaning(checkout), false);
    assertWhole();
    for (const rev of [shas[0], shas[5].slice(0, 12), shas.at(-1), commit()]) {
      const sha = await ensureRevision(runtime, site, rev, DEPLOY);
      const { files } = await captureRevision({ cwd: checkout, rev: sha });
      assert.ok(files.size >= 2 * FILES);
    }
  });

  test('a large checkout with no kept commit is cleaned too, and the next release works', async () => {
    const shas = bloat(8);
    await cleanCheckout(checkout);
    assert.ok((await captureRevision({ cwd: checkout })).files.size > 0, 'the commit it was made with stays');
    assert.equal(await ensureRevision(runtime, site, shas[3], DEPLOY), shas[3]);
    assertWhole();
  });

  test('two releases at once take turns, and both commits arrive', async () => {
    git(source, 'checkout', '-q', '-b', 'feature');
    const feature = commit();
    git(source, 'checkout', '-q', 'main');
    const main = commit();
    const released = (rev, use) => withCheckout(dir, () => ensureRevision(runtime, site, rev, use));
    await Promise.all([released(main, DEPLOY), released(feature, { branch: 'feature' }), released(main, DEPLOY)]);
    assert.deepEqual(new Set(keptShas(checkout)), new Set([main, feature]));
    assertWhole();
  });

  test('a branch preview waits for the checkout', async () => {
    let asked = false;
    const stopped = new Error('far enough');
    const work = {
      input: { site: 'mysite', branch: 'feature', from: { rev: 'a'.repeat(40) }, expect: { sequence: 1 } },
      settings: { stateDir: dir },
      site,
      steps: () => {},
      runtime: {
        siteSettings: async () => {
          asked = true;
          throw stopped;
        },
      },
    };
    let update;
    await withCheckout(dir, async () => {
      update = branchUpdateHandler(work).catch((error) => error);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(asked, false, 'it did not touch the checkout that another one uses');
    });
    assert.equal(await update, stopped);
  });

  test('a cleaning that is stopped does no harm, and the next one does the work', async () => {
    const shas = bloat(8);
    await ensureRevision(runtime, site, shas.at(-1), DEPLOY);
    for (const timeoutMs of [1, 15, 40]) await cleanCheckout(checkout, { timeoutMs }).catch(() => {});
    await assert.rejects(cleanCheckout(checkout, { signal: AbortSignal.abort() }), /stopped before it was done/);
    assertWhole();
    const [old, fresh] = ['tmp_pack_killed', '.tmp-1-pack-running'].map((name) =>
      path.join(packFolder(checkout), name),
    );
    for (const file of [old, fresh]) writeFileSync(file, 'half a pack');
    const twoHoursAgo = Date.now() / 1000 - 7200;
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    await cleanCheckout(checkout);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(fresh), true, 'a new temporary file may belong to a running command');
    assert.equal(await needsCleaning(checkout), false);
    assert.equal(await ensureRevision(runtime, site, shas[2], DEPLOY), shas[2]);
  });

  test('a checkout whose owner turned the cleaning of Git off is not cleaned', async () => {
    bloat(6);
    git(checkout, 'config', 'gc.auto', '0');
    const { bytesBefore, bytesAfter } = await cleanCheckout(checkout);
    assert.equal(bytesAfter, bytesBefore);
  });

  test('a repository that serves only the tips of its branches: a tip is fetched, another commit refused', async () => {
    const strict = await startGitServer(root, { oldProtocol: true });
    try {
      const older = commit();
      const tip = commit();
      const repository = `${strict.url}/${path.basename(dir)}/source`;
      const refused = fetchCommit({ cwd: checkout, repository, sha: older, token: null });
      await assert.rejects(refused, { code: 'CODE_FETCH_FAILED' });
      assert.equal(await hasCommit(checkout, older), false);
      await fetchCommit({ cwd: checkout, repository, sha: tip, token: null });
      assert.equal(await hasCommit(checkout, tip), true);
    } finally {
      strict.close();
    }
  });

  test('a missing checkout is made again; a folder with something in it is left alone', async () => {
    const sha = commit();
    rmSync(checkout, { recursive: true });
    assert.equal(await ensureRevision(runtime, site, sha, DEPLOY), sha);
    assert.ok((await captureRevision({ cwd: checkout, rev: sha })).files.size >= 2 * FILES);
    const { repository } = await runtime.siteSettings('mysite');
    assert.equal(git(checkout, 'remote', 'get-url', 'origin'), repository);

    rmSync(checkout, { recursive: true });
    mkdirSync(checkout);
    writeFileSync(path.join(checkout, 'notes.txt'), 'mine');
    await assert.rejects(ensureRevision(runtime, site, sha, DEPLOY));
    assert.deepEqual(readdirSync(checkout), ['notes.txt']);
  });
});
