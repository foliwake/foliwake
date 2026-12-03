// createTestRepository (foliwake/plugin-testing, draft Git acquisition): the same
// contract as the real providers (GAC-6) — checked against the engine
// acquisition over the emulator on the same tree, and used the way a
// connector unit test would use it (no HTTP).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { createTestRepository } from '../../dist/sources/plugin-testing.js';
import { startEmulator, Repos } from './emulator.js';
import { gh, session } from './acquire-helpers.js';
import { gitPlugin, page } from './git-plugin.js';
import { removeDir, tempDir } from './helpers.js';

const LFS = 'version https://git-lfs.github.com/spec/v1\noid sha256:aa\nsize 9\n';
const TREE = {
  'docs/a.md': '# A\n',
  'docs/run.sh': { mode: '100755', data: '#!/bin/sh\n' },
  'docs/link.md': { symlink: 'a.md' },
  'docs/sub': { gitlink: '4'.repeat(40) },
  'docs/lfs.png': LFS,
  'docs/deep/x.txt': 'excluded\n',
  'docs/.hidden/h.md': 'hidden\n',
  'docs/big.md': 'b'.repeat(5000),
  'outside.md': 'o\n',
};
let emulator;
let root;
const dirs = [];
before(async () => {
  root = await tempDir('repos');
  emulator = await startEmulator({ repos: new Repos(root) });
  await emulator.repos.create('acme/same', TREE);
});
after(async () => {
  await emulator?.close();
  await Promise.all([root, ...dirs].map(removeDir));
});

const REQUEST = gh('acme/same', { include: { extensions: ['.md', '.png', '.sh'], hidden: false } });

test('same entries, flags and reads as the engine acquisition on the same tree', async () => {
  const repo = createTestRepository({ tree: TREE, maxBlobBytes: 4000 });
  repo.requestRepository(REQUEST);
  repo.endCreate();
  const access = repo.repositoryFor();
  const pinA = await access.pin();
  const state = await tempDir('state');
  dirs.push(state);
  const real = session(emulator, { stateDir: state, request: REQUEST, options: { maxBlobBytes: 4000 } });
  const pinB = await real.access.pin();
  assert.equal(pinA.treeOid, pinB.treeOid, 'the same Git tree id');
  const strip = (entries) => entries.map((e) => ({ path: e.path, type: e.type, mode: e.mode, oid: e.oid, readable: e.readable, lfsPointer: e.lfsPointer, rawPathBase64: e.rawPathBase64 }));
  assert.deepEqual(strip(await access.entries()), strip(await real.access.entries()));
  for (const e of await access.entries()) {
    const a = await access.read(e.path, 1 << 20).then((b) => Buffer.from(b).toString('hex'), (err) => err.code);
    const b = await real.access.read(e.path, 1 << 20).then((x) => Buffer.from(x).toString('hex'), (err) => err.code);
    assert.equal(a, b, e.path);
  }
  for (const path of ['nope.md']) assert.equal(await access.read(path, 10).catch((e) => e.code), await real.access.read(path, 10).catch((e) => e.code));
  await real.session.close();
});

test('the engine request checker and session rules', async () => {
  const repo = createTestRepository({ tree: TREE });
  assert.throws(() => repo.requestRepository({ ...REQUEST, repository: 'http://github.com/a/b' }), (e) => e.code === 'SOURCE_CONFIG_INVALID');
  assert.throws(() => repo.requestRepository({ ...REQUEST, repository: 'https://example.org/a/b' }), (e) => e.code === 'SOURCE_UNSUPPORTED');
  repo.requestRepository(REQUEST);
  repo.requestRepository(REQUEST); // an identical repeat is ignored
  assert.throws(() => repo.requestRepository({ ...REQUEST, subfolder: '' }), (e) => e.code === 'SOURCE_CONFIG_INVALID');
  repo.endCreate();
  assert.throws(() => repo.requestRepository(REQUEST), (e) => e.code === 'SOURCE_UNSUPPORTED');
  const access = repo.repositoryFor();
  await assert.rejects(access.entries(), (e) => e.code === 'SOURCE_INVALID_OUTPUT');
  const { commit } = await access.resolve();
  repo.commit({ ...TREE, 'docs/a.md': '# moved on\n' });
  assert.equal((await access.pin()).commit, commit, 'one commit per session');
  assert.equal(Buffer.from(await access.read('a.md', 100)).toString(), '# A\n');
  await assert.rejects(repo.repositoryFor({ signal: AbortSignal.abort() }).read('a.md', 100), (e) => e.code === 'SOURCE_CANCELLED');
  const missing = createTestRepository({ tree: TREE });
  missing.requestRepository({ ...REQUEST, subfolder: 'nope' });
  await assert.rejects(missing.repositoryFor().pin(), (e) => e.code === 'SOURCE_CONFIG_INVALID');
  const limited = createTestRepository({ tree: TREE, failures: { pin: { code: 'SOURCE_RATE_LIMITED', retryAfterMs: 5000 } } });
  limited.requestRepository(REQUEST);
  await assert.rejects(limited.repositoryFor().pin(), (e) => e.code === 'SOURCE_RATE_LIMITED' && e.retryAfterMs === 5000 && e.retryable === true);
});

test('a connector unit test with createTestRepository: pages and media, no HTTP', async () => {
  const plugin = gitPlugin();
  const repo = createTestRepository({ tree: { 'docs/index.md': page('home', 'Home', '/docs', 'Hi.', 'img/x.png'), 'docs/img/x.png': 'png-bytes', 'docs/guide.md': page('guide', 'Guide', '/docs/guide') } });
  const session = await plugin.create({ repository: 'https://github.com/acme/unit', branch: 'main', subfolder: 'docs' }, { sourceId: 'docs', credentials: {}, logger: { info() {}, warn() {} }, requestRepository: (r) => repo.requestRepository(r) });
  repo.endCreate();
  const op = { signal: new AbortController().signal, deadline: Date.now() + 10_000, limits: { maxItems: 10, maxPageBytes: 1 << 20, maxMediaBytes: 1 << 20, maxRequests: 100 }, scratchDir: '/nonexistent', fetch: async () => assert.fail('no op.fetch'), logger: { info() {}, warn() {} } };
  const withRepo = () => ({ ...op, repository: repo.repositoryFor(op) });
  const scan = await session.beginScan({ kind: 'all' }, withRepo());
  const batch = await session.listItems(scan.scanId, null, withRepo());
  assert.deepEqual(batch.items.map((i) => i.nativeId).sort(), ['guide', 'home']);
  const home = await session.readPage({ scanId: scan.scanId, nativeId: 'home', pageId: 'home', expectedRevision: scan.revision }, withRepo());
  assert.equal(home.kind, 'ready');
  const media = await session.readMedia({ scanId: scan.scanId, nativeId: 'home', handle: home.media[0].handle }, withRepo());
  assert.equal(Buffer.from(media.bytes).toString(), 'png-bytes');
  // Without op.repository the connector fails closed.
  await assert.rejects(session.beginScan({ kind: 'all' }, op), (e) => e.code === 'SOURCE_UNSUPPORTED');
});
