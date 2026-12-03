// Engine-level Git acquisition against the emulator (design §6
// "Providers", "Plan", "Rate limits", "Auth / redirects", "Cache"): both
// providers, scenarios a–e incl. both short circuits, forced archive and
// per-file on an export-attribute/LFS/gitlink/symlink fixture (result =
// git ls-tree + blob hashes), configuration errors, listing verification,
// truncated listings, include semantics, reads, plan decisions.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { acquisitionRoot } from '../../dist/sources/acquisition/cache.js';
import { startEmulator, Repos } from './emulator.js';
import { PNG, expectedEntries, gh, gl, hostsSince, readAllReadable, session } from './acquire-helpers.js';
import { removeDir, tempDir } from './helpers.js';

let emulator;
let root;
const dirs = [];
before(async () => {
  root = await tempDir('repos');
  emulator = await startEmulator({ repos: new Repos(root), treeMaxEntries: 100_000 });
});
after(async () => {
  await emulator?.close();
  await Promise.all([root, ...dirs].map(removeDir));
});
async function stateDir() {
  const d = await tempDir('state');
  dirs.push(d);
  return d;
}

const LFS = 'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n';
const BASE = {
  'docs/index.md': '# Home\n\n![road](images/road.png)\n',
  'docs/guide/intro.md': '# Intro\n',
  'docs/images/road.png': PNG,
  'docs/.hidden/secret.md': 'hidden\n',
  'docs/notes.txt': 'not selected\n',
  'other/outside.md': 'outside the folder\n',
};

for (const [provider, req, project] of [
  ['github', gh, 'acme/site'],
  ['gitlab', gl, 'group/site'],
]) {
  describe(`${provider}: scenarios a–e`, () => {
    let commit0;
    before(async () => {
      commit0 = await emulator.repos.create(project, BASE);
    });

    test('a–e: first sync, unchanged commit, one page, one image, change outside the folder', async () => {
      const state = await stateDir();
      const include = { extensions: ['.md', '.png'], hidden: false };
      // a. first sync: small folder → per-file.
      let from = emulator.stats.hits.length;
      const a = session(emulator, { stateDir: state, request: req(project, { include }) });
      const pin = await a.access.pin();
      assert.equal(pin.commit, commit0);
      assert.equal(pin.treeOid, await emulator.repos.treeOf(project, commit0, 'docs'));
      assert.equal(pin.provider, provider);
      assert.equal(a.session.report.method, 'per-file');
      const entries = await a.access.entries();
      assert.deepEqual(entries.map((e) => ({ path: e.path, type: e.type, mode: e.mode, oid: e.oid })), await expectedEntries(emulator.repos, project, commit0, 'docs'), 'entries = git ls-tree -r -t, in Git tree order');
      assert.ok(Object.isFrozen(entries) && Object.isFrozen(entries[0]));
      const readable = Object.fromEntries(entries.filter((e) => e.type === 'blob').map((e) => [e.path, e.readable]));
      assert.deepEqual(readable, { '.hidden/secret.md': false, 'guide/intro.md': true, 'images/road.png': true, 'index.md': true, 'notes.txt': false }, 'include filters downloads, never the listing (GAC-1)');
      await readAllReadable(a.access);
      assert.equal(a.session.report.downloaded, 3);
      await a.session.close();
      // b. unchanged commit: the cached result, one ls-refs request only.
      from = emulator.stats.hits.length;
      const b = session(emulator, { stateDir: state, request: req(project, { include }) });
      assert.deepEqual(await b.access.pin(), pin);
      assert.equal(b.session.report.method, 'cache-commit');
      assert.deepEqual(hostsSince(emulator, from), { [provider === 'github' ? 'github.com' : 'gitlab.com']: 1 });
      await b.session.close();
      // c. one page changes → one download.
      await emulator.repos.commit(project, { 'docs/guide/intro.md': '# Intro v2\n' });
      const c = session(emulator, { stateDir: state, request: req(project, { include }) });
      await c.access.pin();
      assert.deepEqual([c.session.report.method, c.session.report.downloaded], ['per-file', 1]);
      assert.equal(Buffer.from(await c.access.read('guide/intro.md', 100)).toString(), '# Intro v2\n');
      await c.session.close();
      // d. one image changes → one download.
      await emulator.repos.commit(project, { 'docs/images/road.png': Buffer.concat([PNG, Buffer.from([1])]) });
      const d = session(emulator, { stateDir: state, request: req(project, { include }) });
      await d.access.pin();
      assert.deepEqual([d.session.report.method, d.session.report.downloaded], ['per-file', 1]);
      await d.session.close();
      // e. change outside the folder → same folder tree: re-recorded, no listing, no blob.
      const commitE = await emulator.repos.commit(project, { 'other/outside.md': 'changed\n' });
      from = emulator.stats.hits.length;
      const e = session(emulator, { stateDir: state, request: req(project, { include }) });
      const pinE = await e.access.pin();
      assert.equal(pinE.commit, commitE);
      assert.equal(e.session.report.method, 'cache-tree');
      assert.equal(e.session.report.downloaded, 0);
      assert.ok(e.session.report.requests <= 3, `ls-refs + folder tree id only (${e.session.report.requests})`);
      assert.ok(!emulator.stats.hits.slice(from).some((h) => /\/(raw|blobs|tarball|archive)/.test(h.path) || h.host.startsWith('raw.')), 'no blob or archive request');
      await e.session.close();
    });
  });
}

describe('export attributes, LFS, gitlinks, symlinks: archive and per-file give the Git tree on both providers', () => {
  const files = {
    'docs/a.md': '# A\n',
    'docs/run.sh': { mode: '100755', data: '#!/bin/sh\n' },
    'docs/ignored.md': 'export-ignore: absent from archives\n',
    'docs/subst.md': 'commit $Format:%H$\n',
    'docs/crlf.txt': 'line\n',
    'docs/lfs.png': LFS,
    'docs/link.md': { symlink: 'a.md' },
    'docs/sub': { gitlink: '1'.repeat(40) },
    'docs/empty.md': '',
    'docs/café.md': 'NFC\n',
    'docs/café-nfd.md': 'NFD\n',
    'docs/Case.md': { indexOnly: 'upper\n' },
    'docs/case.md': 'lower\n',
    '.gitattributes': 'docs/ignored.md export-ignore\ndocs/subst.md export-subst\ndocs/crlf.txt eol=crlf\n',
  };
  for (const [provider, req, project] of [
    ['github', gh, 'acme/attrs'],
    ['gitlab', gl, 'group/attrs'],
  ]) {
    for (const method of ['archive', 'per-file']) {
      test(`${provider}, ${method} forced`, async () => {
        const commit = (await emulator.repos.head(project).catch(() => null)) ?? (await emulator.repos.create(project, files));
        const s = session(emulator, { stateDir: await stateDir(), request: req(project), options: { method } });
        const pin = await s.access.pin();
        assert.equal(pin.commit, commit);
        assert.equal(s.session.report.method, method);
        const entries = await s.access.entries();
        assert.deepEqual(entries.map((e) => ({ path: e.path, type: e.type, mode: e.mode, oid: e.oid })), await expectedEntries(emulator.repos, project, commit, 'docs'));
        const bytes = await readAllReadable(s.access); // every read re-hashed against its blob id
        assert.ok(bytes['subst.md'] && bytes['ignored.md'], 'export-subst and export-ignore files are the Git blobs');
        const by = Object.fromEntries(entries.map((e) => [e.path, e]));
        assert.deepEqual([by['link.md'].readable, by['link.md'].lfsPointer], [false, null], 'a symlink is listed, never downloaded');
        assert.deepEqual([by.sub.type, by.sub.mode, by.sub.readable, by.sub.size], ['commit', '160000', false, null], 'a gitlink is listed, never fetched');
        assert.deepEqual([by['lfs.png'].readable, by['lfs.png'].lfsPointer], [true, true], 'an LFS pointer is stored and flagged, never resolved');
        assert.equal(by['a.md'].lfsPointer, false);
        assert.equal(by['run.sh'].mode, '100755');
        assert.ok(by['Case.md'] && by['case.md'] && by['café.md'] && by['café-nfd.md'], 'byte-exact paths: case kept, no Unicode normalization');
        await assert.rejects(s.access.read('café.md', 100), (e) => e.code === 'SOURCE_ITEM_MISSING', 'NFD spelling of an NFC name is another path');
        if (method === 'archive') {
          assert.ok(s.session.report.repaired >= 2, `export-ignore and export-subst repaired by blob id (${s.session.report.repaired})`);
          assert.ok(s.session.report.notes.some((n) => n.code === 'ACQUISITION_TREE_MISMATCH' && n.severity === 'info'));
        }
        assert.ok(s.session.report.notes.some((n) => n.code === 'ACQUISITION_UNVERIFIED_LINK' && n.severity === 'info'), 'the commit→tree link is reported (GAQ-3)');
        await s.session.close();
      });
    }
  }
});

describe('configuration errors, branches, repositories', () => {
  before(async () => {
    await emulator.repos.create('acme/errors', { 'docs/a.md': 'a\n', 'file.md': 'f\n', 'mod': { gitlink: '2'.repeat(40) } });
  });
  for (const [subfolder, pattern] of [
    ['missing', /does not exist/],
    ['file.md', /not a folder.*file/],
    ['mod', /not a folder.*submodule/],
    ['docs/a.md', /not a folder.*file/],
  ]) {
    test(`subfolder "${subfolder}" → SOURCE_CONFIG_INVALID, never an empty tree`, async () => {
      const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/errors', { subfolder }) });
      await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_CONFIG_INVALID' && pattern.test(e.message) && e.retryable === false);
      await s.session.close();
    });
  }
  test('a missing branch is SOURCE_UNAVAILABLE retryable:false and says the repository is reachable; a missing repository says "not found or not accessible"', async () => {
    const branch = session(emulator, { stateDir: await stateDir(), request: gh('acme/errors', { ref: { kind: 'branch', name: 'nope' } }) });
    await assert.rejects(branch.access.resolve(), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable === false && /reachable but has no branch "nope"/.test(e.message));
    const repo = session(emulator, { stateDir: await stateDir(), request: gh('acme/nothing-here') });
    await assert.rejects(repo.access.resolve(), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable === false && /not found or not accessible/.test(e.message) && !/branch/.test(e.message));
  });
  test('entries() and read() before pin() → SOURCE_INVALID_OUTPUT; resolve() pins nothing but fixes the session commit', async () => {
    const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/errors') });
    await assert.rejects(s.access.entries(), (e) => e.code === 'SOURCE_INVALID_OUTPUT');
    await assert.rejects(s.access.read('a.md', 10), (e) => e.code === 'SOURCE_INVALID_OUTPUT');
    const { commit } = await s.access.resolve();
    await emulator.repos.commit('acme/errors', { 'docs/a.md': 'moved on\n' });
    assert.equal((await s.access.pin()).commit, commit, 'one commit per session: the branch moving afterwards changes nothing');
    assert.equal(Buffer.from(await s.access.read('a.md', 10)).toString(), 'a\n');
    await s.session.close();
  });
});

describe('reads', () => {
  test('read(): missing, directory, symlink, gitlink, excluded, maxBytes, per-blob cap; a tampered object is evicted and repaired by the next sync only', async () => {
    const big = Buffer.alloc(3000, 7);
    await emulator.repos.create('acme/reads', { 'docs/a.md': 'aaa\n', 'docs/dir/x.md': 'x\n', 'docs/l': { symlink: 'a.md' }, 'docs/g': { gitlink: '3'.repeat(40) }, 'docs/x.txt': 'excluded\n', 'docs/big.md': big });
    const state = await stateDir();
    const s = session(emulator, { stateDir: state, request: gh('acme/reads', { include: { extensions: ['.md'] } }), options: { maxBlobBytes: 2000 } });
    await s.access.pin();
    const code = async (path, max = 100) => s.access.read(path, max).then(() => 'ok', (e) => e.code);
    assert.equal(await code('nope.md'), 'SOURCE_ITEM_MISSING');
    assert.equal(await code('dir'), 'SOURCE_UNSUPPORTED');
    assert.equal(await code('l'), 'SOURCE_UNSUPPORTED');
    assert.equal(await code('g'), 'SOURCE_UNSUPPORTED');
    assert.equal(await code('x.txt'), 'SOURCE_UNSUPPORTED', 'excluded by include: distinct from missing');
    assert.equal(await code('big.md', 1 << 20), 'SOURCE_LIMIT_EXCEEDED', 'over the per-blob cap');
    assert.equal(await code('a.md', 2), 'SOURCE_LIMIT_EXCEEDED', 'over maxBytes');
    assert.equal(await code('a.md'), 'ok');
    const big2 = (await s.access.entries()).find((e) => e.path === 'big.md');
    assert.deepEqual([big2.readable, big2.size, big2.lfsPointer], [false, 3000, null]);
    // Tamper with the stored object of a.md.
    const { readdir, writeFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const oid = (await s.access.entries()).find((e) => e.path === 'a.md').oid;
    const bindingDir = path.join(acquisitionRoot(state, 'git'), (await readdir(acquisitionRoot(state, 'git')))[0]);
    await writeFile(path.join(bindingDir, 'objects', oid.slice(0, 2), oid), 'tampered');
    await assert.rejects(s.access.read('a.md', 100), (e) => e.code === 'SOURCE_UNAVAILABLE' && e.retryable === true);
    await s.session.close();
    const again = session(emulator, { stateDir: state, request: gh('acme/reads', { include: { extensions: ['.md'] } }), options: { maxBlobBytes: 2000 } });
    await again.access.pin();
    assert.deepEqual([again.session.report.method, again.session.report.downloaded], ['per-file', 1], 'only the evicted blob is downloaded again');
    assert.equal(Buffer.from(await again.access.read('a.md', 100)).toString(), 'aaa\n');
    await again.session.close();
  });
});

describe('self-managed GitLab and names JSON cannot carry', () => {
  test('a self-managed GitLab works only with an explicit provider "gitlab"', async () => {
    await emulator.repos.create('team/selfhosted', { 'docs/a.md': 'a\n' });
    const request = { kind: 'git', repository: 'https://gitlab.example.test/team/selfhosted.git', ref: { kind: 'branch', name: 'main' }, subfolder: 'docs' };
    assert.throws(() => session(emulator, { stateDir: null, request }), (e) => e.code === 'SOURCE_UNSUPPORTED' && /provider "gitlab"/.test(e.message));
    const s = session(emulator, { stateDir: await stateDir(), request: { ...request, provider: 'gitlab' } });
    const pin = await s.access.pin();
    assert.equal(pin.provider, 'gitlab');
    assert.equal(Buffer.from(await s.access.read('a.md', 10)).toString(), 'a\n');
    await s.session.close();
  });

  test('a file name that is not UTF-8: the forge JSON cannot carry it, so the listing fails verification (never a lossy tree)', async () => {
    const { execFileSync } = await import('node:child_process');
    await emulator.repos.create('acme/latin1', { 'docs/a.md': 'a\n' });
    const gitDir = emulator.repos.gitDir('acme/latin1');
    const env = { ...process.env, GIT_INDEX_FILE: `${gitDir}/tmp-index`, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const blob = execFileSync('git', ['--git-dir', gitDir, 'hash-object', '-w', '--stdin'], { input: 'latin-1 name\n', env }).toString().trim();
    execFileSync('git', ['--git-dir', gitDir, 'read-tree', 'HEAD'], { env });
    execFileSync('git', ['--git-dir', gitDir, 'update-index', '--add', '--index-info'], { input: Buffer.concat([Buffer.from(`100644 ${blob}\tdocs/caf`), Buffer.from([0xe9]), Buffer.from('.md\n')]), env });
    const tree = execFileSync('git', ['--git-dir', gitDir, 'write-tree'], { env }).toString().trim();
    const parent = execFileSync('git', ['--git-dir', gitDir, 'rev-parse', 'HEAD'], { env }).toString().trim();
    const commit = execFileSync('git', ['--git-dir', gitDir, 'commit-tree', tree, '-p', parent, '-m', 'latin1'], { env }).toString().trim();
    execFileSync('git', ['--git-dir', gitDir, 'update-ref', 'refs/heads/main', commit], { env });
    const s = session(emulator, { stateDir: await stateDir(), request: gh('acme/latin1') });
    await assert.rejects(s.access.pin(), (e) => e.code === 'SOURCE_UNAVAILABLE' && /could not be verified/.test(e.message) && /not UTF-8/.test(e.message));
    await s.session.close();
  });
});

describe('review fixes', () => {
  test('returning to an older commit (after its result was collected) gives its bytes; the next session reuses the current result', async () => {
    const { execFileSync } = await import('node:child_process');
    const commitA = await emulator.repos.create('acme/revert', { 'docs/a.md': 'v1\n' });
    const state = await stateDir();
    const pinAt = async () => {
      const s = session(emulator, { stateDir: state, request: gh('acme/revert'), options: { keepResults: 2, maxCacheBytes: 1 } });
      const pin = await s.access.pin();
      const text = Buffer.from(await s.access.read('a.md', 100)).toString();
      await s.session.close();
      return { pin, text, method: s.session.report.method };
    };
    await pinAt(); // R1 (A)
    await emulator.repos.commit('acme/revert', { 'docs/a.md': 'v2\n' });
    await pinAt(); // R2
    await emulator.repos.commit('acme/revert', { 'docs/a.md': 'v3\n' });
    await pinAt(); // R3 current; R1 collected (keepResults 2)
    execFileSync('git', ['--git-dir', emulator.repos.gitDir('acme/revert'), 'update-ref', 'refs/heads/main', commitA]);
    const back = await pinAt();
    assert.equal(back.pin.commit, commitA);
    assert.equal(back.text, 'v1\n');
    const again = await pinAt();
    assert.equal(again.method, 'cache-commit', 'the result of the session before is current and survived GC');
    assert.equal(again.text, 'v1\n');
  });

  test('repository paths with characters outside forge names are refused; tokens with line breaks are refused', async () => {
    assert.throws(() => session(emulator, { stateDir: null, request: gh('acme/site%3Fx') }), (e) => e.code === 'SOURCE_CONFIG_INVALID');
    assert.throws(() => session(emulator, { stateDir: null, request: gh('acme/a b') }), (e) => e.code === 'SOURCE_CONFIG_INVALID');
    assert.throws(() => session(emulator, { stateDir: null, request: gh('acme/site', { auth: { credential: 'token' } }), token: 'abc\r\nX-Evil: 1' }), (e) => e.code === 'SOURCE_CONFIG_INVALID' && !e.message.includes('Evil'));
  });
});
