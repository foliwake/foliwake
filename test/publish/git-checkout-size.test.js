// A server's checkout of a site's code stays about as large as the repository, however many commits are released
// (src/publish/git-kept.ts, src/publish/git-clean.ts), and everything a release needs still works afterwards.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

// First: the handlers and the executor import one another, and this is the way in that the server takes.
import '../../dist/core/index.js';
import { branchUpdateHandler } from '../../dist/core/branches/write-handlers.js';
import { withCheckout, withFreeCheckout } from '../../dist/core/code/checkout.js';
import { ensureRevision } from '../../dist/core/code/fetch-revision.js';
import { initializeSite } from '../../dist/admin/initialize.js';
import { FileLockBusy } from '../../dist/shared/file-lock.js';
import { createHandler } from '../../dist/core/sites/create.js';
import { checkoutFromBundle } from '../../dist/operations/site-creation.js';
import { captureRevision } from '../../dist/publish/git.js';
import { cleanCheckout, needsCleaning } from '../../dist/publish/git-clean.js';
import { fetchCommit, fetchUrlOf, hasCommit } from '../../dist/publish/git-fetch.js';
import { KEPT_COMMITS, keepCommits } from '../../dist/publish/git-kept.js';
import { startGitServer } from './smart-git-server.js';

/** The new files of one commit. */
const FILES = 20;
const DEPLOY = { deploy: true };
/** For tests that wait for another one: a wait that never ends fails here. */
const BOUNDED = { timeout: 30_000 };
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

  const gcLock = () => path.join(checkout, '.git', 'gc.pid.lock');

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

  /** The settings of a site with this checkout, and a state folder of its own. */
  const siteOf = (state, codeRoot = checkout) => ({
    id: 'mysite',
    codeRoot,
    repository: null,
    stateDir: path.join(dir, state),
  });

  /** Another process that holds the checkout until it is killed; it has it when this resolves. */
  async function holder() {
    const module = new URL('../../dist/core/code/checkout.js', import.meta.url).href;
    const code = `import { withCheckout } from ${JSON.stringify(module)};
      const hold = () => { console.log('held'); return new Promise(() => setInterval(() => {}, 1000)); };
      await withCheckout(${JSON.stringify(siteOf('state-of-another'))}, hold);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('exit', () => reject(new Error('it ended before it had the checkout')));
    });
    return child;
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
    const released = (rev, use) => withCheckout(siteOf('state'), () => ensureRevision(runtime, site, rev, use));
    await Promise.all([released(main, DEPLOY), released(feature, { branch: 'feature' }), released(main, DEPLOY)]);
    assert.deepEqual(new Set(keptShas(checkout)), new Set([main, feature]));
    assertWhole();
  });

  /** The work of a branch preview of `feature`. */
  const previewWork = (settings, runtimeOfWork) => ({
    input: { site: 'mysite', branch: 'feature', from: { rev: 'feature' }, expect: { sequence: 1 } },
    settings,
    site,
    steps: () => {},
    runtime: runtimeOfWork,
  });

  test('settings that change while a request waits: it is refused, and touches neither checkout', async () => {
    const settings = { ...(await runtime.siteSettings('mysite')), stateDir: path.join(dir, 'state') };
    const before = git(checkout, 'for-each-ref');
    const other = path.join(dir, 'other-checkout');
    const changes = [
      { codeRoot: other },
      { repository: 'https://example.com/acme/other' },
      { deployBranch: 'release' },
      { buildPrefix: 'builds/' },
      null,
    ];
    for (const change of changes) {
      const changed = change === null ? null : { ...settings, ...change };
      const work = previewWork(settings, {
        ...runtime,
        siteSettings: async () => changed,
        freshSiteSettings: async () => changed,
      });
      await assert.rejects(branchUpdateHandler(work), (error) => error.coreError?.code === 'CODE_SETTINGS_CHANGED');
    }
    assert.equal(existsSync(other), false);
    assert.equal(git(checkout, 'for-each-ref'), before);
  });

  test('settings that change after that: the fetch and the capture stay with the locked checkout', async () => {
    git(source, 'checkout', '-q', '-b', 'feature');
    const feature = commit();
    const settings = { ...(await runtime.siteSettings('mysite')), stateDir: path.join(dir, 'state') };
    const stopped = new Error('far enough');
    let captured;
    const work = previewWork(settings, {
      ...runtime,
      freshSiteSettings: async () => settings,
      siteSettings: async () => ({ ...settings, codeRoot: path.join(dir, 'other-checkout') }),
      openPublisher: async (_site, options) => {
        captured = options.checkout;
        throw stopped;
      },
    });
    await assert.rejects(branchUpdateHandler(work), stopped);
    assert.equal(await hasCommit(checkout, feature), true);
    assert.equal(captured.codeRoot, checkout);
    assert.equal(captured.repository, settings.repository);
  });

  test('a branch preview waits for the checkout', BOUNDED, async () => {
    let asked = false;
    const stopped = new Error('far enough');
    const settings = siteOf('state-of-preview');
    const work = previewWork(settings, {
      freshSiteSettings: async () => settings,
      openPublisher: async () => {
        asked = true;
        throw stopped;
      },
    });
    let update;
    await withCheckout(siteOf('state'), async () => {
      update = branchUpdateHandler(work).catch((error) => error);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(asked, false, 'it did not touch the checkout that another one uses');
    });
    assert.equal(await update, stopped);
  });

  test('a cleaning that is stopped does no harm, and the next one does the work', async () => {
    const shas = bloat(8);
    await ensureRevision(runtime, site, shas.at(-1), DEPLOY);
    for (const timeoutMs of [1, 15, 40]) {
      // It may be done before its time is over; nothing else but its stop may end it.
      const error = await cleanCheckout(checkout, { timeoutMs }).then(
        () => null,
        (reason) => reason,
      );
      if (error !== null) assert.match(error.message, /stopped before it was done/);
      assertWhole();
    }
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

  /** The project of a person around the data folder, with more than enough packs; the names of its pack files. */
  function projectAround() {
    execFileSync('git', ['init', '-q', dir]);
    const names = () => readdirSync(packFolder(dir)).sort();
    for (let i = 0; i < 7; i++) {
      const pack = `${'0'.repeat(39)}${i}`;
      for (const kind of ['pack', 'idx']) writeFileSync(path.join(packFolder(dir), `pack-${pack}.${kind}`), 'theirs');
    }
    return names;
  }

  test('a damaged checkout inside another repository: nothing is cleaned or deleted in either', async () => {
    const theirs = projectAround();
    const before = theirs();
    bloat(6);
    const old = path.join(packFolder(checkout), 'tmp_pack_old');
    writeFileSync(old, 'half a pack');
    utimesSync(old, 1_000_000_000, 1_000_000_000);
    rmSync(path.join(checkout, '.git', 'HEAD'));
    const ours = readdirSync(packFolder(checkout));
    await assert.rejects(cleanCheckout(checkout), /not a whole Git checkout of its own/);
    assert.deepEqual(readdirSync(packFolder(checkout)), ours);
    assert.deepEqual(theirs(), before);
    assert.equal(await hasCommit(checkout, git(source, 'rev-parse', 'HEAD')), false, 'the folder above is not asked');
  });

  test('variables of Git around the server lead to no other repository', async () => {
    const theirs = projectAround();
    const before = theirs();
    const shas = bloat(6);
    process.env.GIT_DIR = path.join(dir, '.git');
    process.env.GIT_OBJECT_DIRECTORY = path.join(dir, '.git', 'objects');
    try {
      assert.equal(await ensureRevision(runtime, site, shas[0], DEPLOY), shas[0]);
      assert.equal((await captureRevision({ cwd: checkout, rev: shas[0] })).sha, shas[0]);
      assert.ok((await cleanCheckout(checkout)) !== null);
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_OBJECT_DIRECTORY;
    }
    assert.equal(await needsCleaning(checkout), false);
    assert.deepEqual(theirs(), before);
  });

  test('a stopped cleaning is over only when every process of Git has ended', BOUNDED, async () => {
    const bin = path.join(dir, 'bin');
    const [ready, last] = ['ready', 'last'].map((name) => path.join(dir, name));
    mkdirSync(bin);
    // A Git whose cleaning starts a helper: Git itself ends at once when it is stopped, the helper a moment later.
    const helper = `trap 'sleep 0.4; echo > "${last}"; exit' TERM; echo > "${ready}"; while :; do sleep 0.05; done`;
    const script = [
      '#!/bin/sh',
      '[ "$1" = config ] && exit 1',
      '[ "$1" = rev-parse ] && echo "$PWD/.git" && exit',
      'echo > "$PWD/.git/gc.pid.lock"',
      `( ${helper} ) &`,
      'wait',
    ];
    writeFileSync(path.join(bin, 'git'), script.join('\n'), { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const stopping = new AbortController();
      const cleaning = assert.rejects(cleanCheckout(checkout, { signal: stopping.signal }), /stopped/);
      while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 10));
      stopping.abort();
      await cleaning;
      assert.equal(existsSync(last), true, "the helper's last act came first");
      assert.equal(existsSync(gcLock()), false, 'the lock of the stopped Git stops no later cleaning');
    } finally {
      process.env.PATH = PATH;
    }
  });

  test('a lock of a cleaning that was killed: an old one goes, a new one may belong to a running Git', async () => {
    bloat(6);
    writeFileSync(gcLock(), '');
    await assert.rejects(cleanCheckout(checkout), /gc\.pid\.lock/);
    await assert.rejects(cleanCheckout(checkout, { signal: AbortSignal.abort() }), /stopped before it was done/);
    assert.equal(existsSync(gcLock()), true, 'it was there before, so it is not of the stopped cleaning');
    utimesSync(gcLock(), 1_000_000_000, 1_000_000_000);
    await cleanCheckout(checkout);
    assert.equal(existsSync(gcLock()), false);
    assert.equal(await needsCleaning(checkout), false);
  });

  test('a checkout whose owner turned the cleaning of Git off is not cleaned', async () => {
    bloat(6);
    git(checkout, 'config', 'gc.auto', '0');
    const old = path.join(packFolder(checkout), 'tmp_pack_mine');
    writeFileSync(old, 'half a pack');
    utimesSync(old, 1_000_000_000, 1_000_000_000);
    const names = readdirSync(packFolder(checkout));
    assert.equal(await cleanCheckout(checkout), null);
    assert.deepEqual(readdirSync(packFolder(checkout)), names, 'nothing went, the old temporary file neither');
  });

  test('one checkout has one lock: for sites with other state, through a link, and for another process', async () => {
    const link = path.join(dir, 'link');
    symlinkSync(checkout, link);
    const other = siteOf('state-b', link);
    const free = () => withFreeCheckout(other, async () => 'free');
    await withCheckout(siteOf('state-a'), () => assert.rejects(free(), FileLockBusy));
    assert.equal(await free(), 'free');
    const child = await holder();
    const ended = new Promise((resolve) => child.once('exit', resolve));
    try {
      await assert.rejects(free(), FileLockBusy);
    } finally {
      child.kill('SIGKILL');
      await ended;
    }
    assert.equal(await free(), 'free', 'the lock ends with its process');
  });

  test('the first code of a site and the initialization in the dashboard wait for the checkout', BOUNDED, async () => {
    const settings = { ...siteOf('state-new'), missingCredentials: ['A_KEY'], configFile: 'x' };
    const ended = [];
    const note = (name) => () => ended.push(name);
    const fresh = { ...settings, missingCredentials: [] };
    const creation = {
      settings,
      site,
      input: null,
      runtime: { siteSettings: async () => fresh, freshSiteSettings: async () => fresh },
    };
    let both;
    await withCheckout(siteOf('state'), async () => {
      both = [createHandler(creation).catch(note('create')), initializeSite(settings).catch(note('initialize'))];
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(ended, []);
    });
    await Promise.all(both);
    assert.deepEqual(ended.sort(), ['create', 'initialize']);
  });

  /** Asks for a release with other settings of the site; answers the refusal's code. */
  async function refusalWith(changed) {
    const settings = { ...(await runtime.siteSettings('mysite')), ...changed };
    const error = await ensureRevision({ ...runtime, siteSettings: async () => settings }, site, 'main', DEPLOY).then(
      () => null,
      (reason) => reason,
    );
    return error.coreError?.code ?? error.code;
  }

  test('an address with a password, a query or a fragment is refused before anything is made', async () => {
    rmSync(checkout, { recursive: true });
    for (const repository of [
      'https://someone:not-real@example.com/acme/site.git',
      'https://example.com/acme/site?token=not-real',
      'ssh://git:not-real@example.com/acme/site',
      'git@example.com:acme/site?token=not-real',
      'git@example.com:acme/site#not-real',
      'git:not-real@example.com:acme/site',
      'https://DOMAIN\\someone:not-real@example.com/acme/site.git',
      'https://exa\tmple/someone:not-real@example.com/acme/site.git',
      'https:///someone:not-real@example.com/acme/site.git',
      'https:someone:not-real@example.com/acme/site.git',
      'https://someone:not-real@example.com:port/acme/site.git',
    ]) {
      assert.equal(fetchUrlOf(repository), null, repository);
      assert.equal(await refusalWith({ repository }), 'CODE_FETCH_UNAVAILABLE');
      const bundle = { codeRoot: checkout, bundle: path.join(dir, 'none', 'x.bundle'), commit: 'a'.repeat(40) };
      await assert.rejects(checkoutFromBundle({ ...bundle, repository }), (error) => {
        assert.equal(error.code, 'CODE_REPOSITORY_INVALID');
        return !error.message.includes('not-real');
      });
      assert.equal(existsSync(checkout), false);
    }
  });

  test("another repository's checkout, or a folder inside one, gets nothing", async () => {
    const before = [git(checkout, 'for-each-ref'), readFileSync(path.join(checkout, '.git', 'config'), 'utf8')];
    commit();
    const elsewhere = `${server.url}/another/repository`;
    assert.equal(await refusalWith({ repository: elsewhere }), 'CODE_REPOSITORY_MISMATCH');
    const inside = path.join(checkout, 'components');
    assert.equal(await refusalWith({ codeRoot: inside }), 'CODE_ROOT_NOT_REPOSITORY_ROOT');
    const now = [git(checkout, 'for-each-ref'), readFileSync(path.join(checkout, '.git', 'config'), 'utf8')];
    assert.deepEqual(now, before);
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
