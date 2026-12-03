// sites.create against hostile input, concurrency and crashes:
// symbolic links out of the project, bundle bombs, global Git hooks and filters,
// verification outside a repository, concurrent registry writers, and every crash
// window of a creation recovered through the operations path.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { checkoutFromBundle, claimFolders, entryHash } from '../../dist/operations/site-creation.js';
import { fileSiteRegistry } from '../../dist/operations/site-registry.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const store = localStoreConfig();
const prefix = `foliwake-test-sh${randomBytes(3).toString('hex')}`;
const admin = asRole('acme', 'admin');
const GIT_ID = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];

/** A repository with `files` ({ path: text | { link } | { zeros: bytes } }) committed; its bundle and commit. */
async function bundleOf(dir, files) {
  const repo = await mkdtemp(path.join(dir, 'repo-'));
  await run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  for (const [file, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    if (typeof body === 'string') await writeFile(path.join(repo, file), body);
    else if (body.link) await run('ln', ['-s', body.link, path.join(repo, file)]);
    else await writeFile(path.join(repo, file), Buffer.alloc(body.zeros));
  }
  await run('git', [...GIT_ID, 'add', '-A'], { cwd: repo });
  await run('git', [...GIT_ID, 'commit', '-q', '-m', 'c'], { cwd: repo });
  const commit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
  const file = path.join(repo, '..', `${path.basename(repo)}.bundle`);
  await run('git', ['bundle', 'create', '--quiet', file, 'HEAD'], { cwd: repo });
  return { file, bundle: (await readFile(file)).toString('base64'), commit, repo };
}

describe('sites.create hardening', { timeout: 180_000, skip: SKIP_STORE }, () => {
  let dir;
  let file;
  let good;
  const buckets = new Set();
  const caller = (grant = admin) => {
    const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    return { core: createCaller(runtime, { grant }), runtime };
  };
  const waitFor = (core, site, id) => core.operations.wait({ site, id, until: 'commit', timeoutMs: 60_000 });

  before(async () => {
    process.env.SH_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.SH_TEST_SECRET_KEY = store.secretAccessKey;
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-site-hardening-'));
    file = path.join(dir, 'foliwake.config.json');
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, region: store.region, bucket: `${prefix}-{site}`, accessKeyEnv: 'SH_TEST_ACCESS_KEY', secretKeyEnv: 'SH_TEST_SECRET_KEY', createBucket: true } };
    await writeFile(file, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' }, sites: [], provisioning }, null, 2)}\n`);
    const workspace = await createWorkspace();
    try {
      const commit = await workspace.git('rev-parse', 'HEAD');
      const bundleFile = path.join(dir, 'good.bundle');
      await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
      good = { bundle: (await readFile(bundleFile)).toString('base64'), commit };
    } finally {
      await workspace.remove();
    }
  });
  after(async () => {
    for (const bucket of buckets) await deleteTestBucket({ ...store, bucket }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const bucketGone = (site) => assert.rejects(ensureBucket(createS3Store({ ...store, bucket: `${prefix}-${site}` }), { create: false }), (error) => error.kind === 'missing_bucket');

  test('a symbolic link out of the project (content → another site) is refused before a file is written; the attempt is undone', async () => {
    buckets.add(`${prefix}-evil`);
    const { bundle, commit } = await bundleOf(dir, { 'README.md': 'x', content: { link: '../../other/frontend/content' } });
    const { core, runtime } = caller();
    try {
      const done = await waitFor(core, 'evil', (await core.sites.create({ site: 'evil', code: { bundle, commit }, expect: { absent: true } })).id);
      assert.equal(done.state, 'failed');
      assert.equal(done.error.code, 'CODE_BUNDLE_REFUSED');
      await assert.rejects(stat(path.join(dir, 'sites/evil/frontend')), { code: 'ENOENT' });
      assert.deepEqual((await readdir(path.join(dir, 'sites')).catch(() => [])).filter((name) => name.includes('staging')), []);
      await bucketGone('evil');
    } finally {
      await closeCore(runtime);
    }
    for (const link of ['/etc', '../..', 'a/../../x', '../shared.css']) {
      const bad = await bundleOf(dir, { 'README.md': 'x', 'styles/l': { link } });
      await assert.rejects(checkoutFromBundle({ codeRoot: path.join(dir, `co-${randomBytes(3).toString('hex')}`), bundle: bad.file, commit: bad.commit, repository: null }), (error) => error.code === 'CODE_BUNDLE_REFUSED', link);
    }
    // A link up made of two links that each look harmless: `up -> ..` is refused by itself.
    const chain = await bundleOf(dir, { 'styles/up': { link: '..' }, 'styles/out': { link: 'up/../x' } });
    await assert.rejects(checkoutFromBundle({ codeRoot: path.join(dir, 'co-chain'), bundle: chain.file, commit: chain.commit, repository: null }), (error) => error.code === 'CODE_BUNDLE_REFUSED');
    const inside = await bundleOf(dir, { 'styles/a.css': 'a{}', 'styles/b.css': { link: 'a.css' }, 'styles/sub/c.css': 'c{}', 'styles/c.css': { link: 'sub/c.css' } });
    assert.equal(await checkoutFromBundle({ codeRoot: path.join(dir, 'co-inside'), bundle: inside.file, commit: inside.commit, repository: null }), true, 'a link inside the project is kept');
  });

  test('the local-markdown reader refuses a content folder that leads outside its `within` folder', async () => {
    const { createPlugin } = await import('../../dist/sources/local-markdown/index.js');
    const own = path.join(dir, 'reader/own');
    const other = path.join(dir, 'reader/other/content');
    await mkdir(own, { recursive: true });
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, 'secret.md'), '---\nid: secret\n---\nx\n');
    await run('ln', ['-s', other, path.join(own, 'content')]);
    const session = await createPlugin().create({ root: path.join(own, 'content'), within: own }, { sourceId: 'content' });
    const answer = await session.checkConnection({ signal: new AbortController().signal });
    assert.equal(answer.ok, false);
    assert.equal(answer.diagnostics[0].code, 'SOURCE_FORBIDDEN');
  });

  test('a bundle bomb (a small bundle of a huge file) is refused from the object sizes, nothing is checked out', async () => {
    const bomb = await bundleOf(dir, { 'big.bin': { zeros: 40 * 1024 * 1024 } });
    assert.ok((await stat(bomb.file)).size < 512 * 1024, 'it fits the request limit');
    const codeRoot = path.join(dir, 'co-bomb');
    await assert.rejects(checkoutFromBundle({ codeRoot, bundle: bomb.file, commit: bomb.commit, repository: null }), (error) => error.code === 'CODE_BUNDLE_REFUSED');
    await assert.rejects(stat(codeRoot), { code: 'ENOENT' });
  });

  test('verification works outside any repository and ignores global Git configuration: no hooks, no filters', async () => {
    const marker = path.join(dir, 'ran');
    const hooks = path.join(dir, 'hooks');
    await mkdir(hooks);
    await writeFile(path.join(hooks, 'post-checkout'), `#!/bin/sh\ntouch ${marker}-hook\n`, { mode: 0o755 });
    const global = path.join(dir, 'evil.gitconfig');
    await writeFile(global, `[core]\n\thooksPath = ${hooks}\n[filter "evil"]\n\tsmudge = sh -c 'touch ${marker}-filter; cat'\n\trequired = true\n`);
    const project = await bundleOf(dir, { '.gitattributes': '* filter=evil\n', 'a.txt': 'a' });
    const saved = { cwd: process.cwd(), global: process.env.GIT_CONFIG_GLOBAL };
    process.chdir(os.tmpdir()); // not a repository: `git bundle verify` needs one, and gets its own
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      assert.equal(await checkoutFromBundle({ codeRoot: path.join(dir, 'co-isolated'), bundle: project.file, commit: project.commit, repository: 'https://github.com/acme/x' }), true);
    } finally {
      process.chdir(saved.cwd);
      if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved.global;
    }
    await assert.rejects(stat(`${marker}-hook`), { code: 'ENOENT' });
    await assert.rejects(stat(`${marker}-filter`), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(dir, 'co-isolated/a.txt'), 'utf8'), 'a');
  });

  test('concurrent registry writers in separate processes lose nothing', async () => {
    const cfg = path.join(dir, 'race', 'foliwake.config.json');
    await mkdir(path.dirname(cfg), { recursive: true });
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, bucket: `${prefix}-{site}`, accessKeyEnv: 'SH_TEST_ACCESS_KEY', secretKeyEnv: 'SH_TEST_SECRET_KEY' } };
    await writeFile(cfg, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test' }, sites: [], provisioning }, null, 2)}\n`);
    const script = `
      const { fileSiteRegistry } = await import(${JSON.stringify(path.join(REPO, 'dist/operations/site-registry.js'))});
      const { claimFolders, entryHash } = await import(${JSON.stringify(path.join(REPO, 'dist/operations/site-creation.js'))});
      const registry = fileSiteRegistry({ file: process.argv[1], changed: () => {} });
      const entry = await registry.entryFor({ site: process.argv[2], org: 'acme', repository: null });
      for (let attempt = 0; ; attempt++) {
        try { await registry.register(entry, (folders) => claimFolders(folders, entryHash(entry))); break; }
        catch (error) { if (error.code !== 'SITE_CONFIG_CONFLICT' || attempt > 20) throw error; }
      }`;
    const ids = Array.from({ length: 8 }, (_, i) => `r${i}`);
    const codes = await Promise.all(ids.map((id) => new Promise((resolve) => spawn(process.execPath, ['--input-type=module', '-e', script, cfg, id], { stdio: 'inherit' }).on('exit', resolve))));
    assert.deepEqual(codes, ids.map(() => 0));
    const raw = JSON.parse(await readFile(cfg, 'utf8'));
    assert.deepEqual(raw.sites.map((site) => site.id).sort(), ids);
    assert.deepEqual((await readdir(path.dirname(cfg))).filter((name) => name.endsWith('.tmp')), [], 'no temporary file left (the lock file stays: removing it would let two writers lock two files)');
  });

  test('crash windows: after the folders were claimed, after registration, and with an abandoned operation; recovery then a retry finish the site', async () => {
    buckets.add(`${prefix}-crash1`);
    buckets.add(`${prefix}-crash2`);
    buckets.add(`${prefix}-crash3`);
    const registry = fileSiteRegistry({ file, changed: () => {} });
    // 1. The process died after marking the folders, before the configuration named the site.
    const entry1 = await registry.entryFor({ site: 'crash1', org: 'acme', repository: null });
    await claimFolders({ stateDir: path.join(dir, 'state/crash1'), codeRoot: path.join(dir, 'sites/crash1/frontend') }, entryHash(entry1));
    // 2. The process died after the registration, before its operation was accepted.
    const entry2 = await registry.entryFor({ site: 'crash2', org: 'acme', repository: null });
    await registry.register(entry2, (folders) => claimFolders(folders, entryHash(entry2)));
    const { core, runtime } = caller();
    try {
      for (const site of ['crash1', 'crash2']) {
        const done = await waitFor(core, site, (await core.sites.create({ site, code: good, expect: { absent: true } })).id);
        assert.equal(done.state, 'succeeded', `${site}: ${JSON.stringify(done.error)}`);
        assert.equal(done.result.releaseOne.state, 'done');
      }
    } finally {
      await closeCore(runtime);
    }
    // 3. The process died while its operation ran: the row stays `running` with a lease that ran out.
    const entry3 = await registry.entryFor({ site: 'crash3', org: 'acme', repository: null });
    await registry.register(entry3, (folders) => claimFolders(folders, entryHash(entry3)));
    const again = caller();
    try {
      const core = again.core;
      const settings = await again.runtime.siteSettings('crash3');
      const table = await openOperationTable(settings.dbPath);
      try {
        table.accept({ kind: 'create', org: 'acme', site: 'crash3', input: { site: 'crash3', org: 'acme', repository: null, code: null }, principal: 'account:acc_u1', idempotencyKey: null, requestHash: 'x', leaseUntil: Date.now() - 60_000, now: new Date() });
      } finally {
        table.close();
      }
      assert.equal((await coreErrorOf(core.sites.create({ site: 'crash3', code: good, expect: { absent: true } }))).coreError.code, 'SITE_CREATION_BUSY');
      const recovered = await core.operations.recover({ site: 'crash3', waitMs: null });
      assert.deepEqual(recovered.operations.map((o) => [o.kind, o.state]), [['create', 'failed']]);
      const done = await waitFor(core, 'crash3', (await core.sites.create({ site: 'crash3', code: good, expect: { absent: true } })).id);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      // Finished: the id is taken for good, and no bundle stays behind.
      assert.equal((await coreErrorOf(core.sites.create({ site: 'crash3', code: good, expect: { absent: true } }))).coreError.code, 'SITE_EXISTS');
      await assert.rejects(stat(path.join(dir, 'state/crash3/creation')), { code: 'ENOENT' });
    } finally {
      await closeCore(again.runtime);
    }
  });

  test('the bundle is read before Git: no prerequisites, the commit named, the object count bounded; abandoned staging folders are swept', async () => {
    const project = await bundleOf(dir, { 'a.txt': 'a' });
    await run('git', [...GIT_ID, 'commit', '-q', '--allow-empty', '-m', 'second'], { cwd: project.repo });
    const thin = path.join(dir, 'thin.bundle');
    await run('git', ['bundle', 'create', '--quiet', thin, 'HEAD~1..HEAD'], { cwd: project.repo });
    const second = (await run('git', ['rev-parse', 'HEAD'], { cwd: project.repo })).stdout.trim();
    const codeRoot = path.join(dir, 'co-read');
    await assert.rejects(checkoutFromBundle({ codeRoot, bundle: thin, commit: second, repository: null }), (error) => error.code === 'CODE_BUNDLE_INVALID' && /needs commits it does not hold/.test(error.message));
    await assert.rejects(checkoutFromBundle({ codeRoot, bundle: project.file, commit: 'e'.repeat(40), repository: null }), (error) => error.code === 'CODE_BUNDLE_INVALID');
    const header = Buffer.from(`# v2 git bundle\n${project.commit} HEAD\n\n`);
    const pack = Buffer.alloc(32);
    pack.write('PACK', 0, 'latin1');
    pack.writeUInt32BE(2, 4);
    pack.writeUInt32BE(5_000_000, 8);
    const huge = path.join(dir, 'huge.bundle');
    await writeFile(huge, Buffer.concat([header, pack]));
    await assert.rejects(checkoutFromBundle({ codeRoot, bundle: huge, commit: project.commit, repository: null }), (error) => error.code === 'CODE_BUNDLE_REFUSED' && /5000000 objects/.test(error.message));
    const garbage = path.join(dir, 'garbage.bundle');
    await writeFile(garbage, Buffer.concat([header, Buffer.from('PACK'), randomBytes(200)]));
    await assert.rejects(checkoutFromBundle({ codeRoot, bundle: garbage, commit: project.commit, repository: null }), (error) => error.code === 'CODE_BUNDLE_INVALID');

    await mkdir(`${codeRoot}.staging-deadbeef/leftover`, { recursive: true });
    assert.equal(await checkoutFromBundle({ codeRoot, bundle: project.file, commit: project.commit, repository: null }), true);
    await assert.rejects(stat(`${codeRoot}.staging-deadbeef`), { code: 'ENOENT' });
  });

  test('a create without code that crashed after noting itself done is retried: success is the operation or a live release, not the note', async () => {
    buckets.add(`${prefix}-nocode`);
    const registry = fileSiteRegistry({ file, changed: () => {} });
    const entry = await registry.entryFor({ site: 'nocode', org: 'acme', repository: null });
    await registry.register(entry, (folders) => claimFolders(folders, entryHash(entry)));
    const { core, runtime } = caller();
    try {
      const settings = await runtime.siteSettings('nocode');
      const { writeCreation } = await import('../../dist/operations/site-creation.js');
      await writeCreation(settings.stateDir, { entry: entryHash(entry), state: 'done', operation: null });
      const table = await openOperationTable(settings.dbPath);
      try {
        table.accept({ kind: 'create', org: 'acme', site: 'nocode', input: { site: 'nocode', org: 'acme', repository: null, code: null }, principal: 'account:acc_u1', idempotencyKey: null, requestHash: 'x', leaseUntil: Date.now() - 60_000, now: new Date() });
      } finally {
        table.close();
      }
      await core.operations.recover({ site: 'nocode', waitMs: null });
      const done = await waitFor(core, 'nocode', (await core.sites.create({ site: 'nocode', expect: { absent: true } })).id);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal((await coreErrorOf(core.sites.create({ site: 'nocode', expect: { absent: true } }))).coreError.code, 'SITE_EXISTS', 'after a succeeded create the id is taken');
    } finally {
      await closeCore(runtime);
    }
  });

  test('a finished create is found however many operations came after it, and an attempt without code sweeps abandoned staging', async () => {
    buckets.add(`${prefix}-many`);
    buckets.add(`${prefix}-sweep`);
    const { core, runtime } = caller();
    try {
      const done = await waitFor(core, 'many', (await core.sites.create({ site: 'many', expect: { absent: true } })).id);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      // 250 later failed creates (more than any page of the list) must not hide the success.
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync((await runtime.siteSettings('many')).dbPath);
      try {
        const insert = db.prepare("INSERT INTO core_operations (id, kind, org, site, state, input, principal, request_hash, lease_until, started_at, finished_at) VALUES (?, 'create', 'acme', 'many', 'failed', '{}', 'x', 'x', 0, ?, ?)");
        for (let i = 0; i < 250; i++) insert.run(`co_${randomBytes(16).toString('hex')}`, `2999-01-01T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`, '2999-01-01T00:01:00Z');
      } finally {
        db.close();
      }
      const { writeCreation } = await import('../../dist/operations/site-creation.js');
      const registry = fileSiteRegistry({ file, changed: () => {} });
      await writeCreation((await runtime.siteSettings('many')).stateDir, { entry: entryHash(await registry.registered('many')), state: 'failed', operation: null });
      assert.equal((await coreErrorOf(core.sites.create({ site: 'many', expect: { absent: true } }))).coreError.code, 'SITE_EXISTS');
    } finally {
      await closeCore(runtime);
    }

    const registry = fileSiteRegistry({ file, changed: () => {} });
    const entry = await registry.entryFor({ site: 'sweep', org: 'acme', repository: null });
    await registry.register(entry, (folders) => claimFolders(folders, entryHash(entry)));
    await mkdir(path.join(dir, 'sites/sweep/frontend.staging-0dead0/files'), { recursive: true });
    const again = caller();
    try {
      const done = await waitFor(again.core, 'sweep', (await again.core.sites.create({ site: 'sweep', expect: { absent: true } })).id);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      await assert.rejects(stat(path.join(dir, 'sites/sweep/frontend.staging-0dead0')), { code: 'ENOENT' });
    } finally {
      await closeCore(again.runtime);
    }
  });

  test('a refused registration takes back only its own mark: another claim, a later state and bundles stay', async () => {
    const { releaseFolders } = await import('../../dist/operations/site-creation.js');
    const folders = { stateDir: path.join(dir, 'state/owned'), codeRoot: path.join(dir, 'sites/owned/frontend') };
    const mine = await claimFolders(folders, 'e1');
    await mkdir(path.join(folders.stateDir, 'creation'), { recursive: true });
    await writeFile(path.join(folders.stateDir, 'creation', 'x.bundle'), 'b');
    await releaseFolders(folders, 'not-my-token');
    assert.equal(JSON.parse(await readFile(path.join(folders.stateDir, 'creation.json'), 'utf8')).claim, mine, 'another token removes nothing');
    await releaseFolders(folders, mine);
    await assert.rejects(stat(path.join(folders.stateDir, 'creation.json')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(folders.stateDir, 'creation', 'x.bundle'), 'utf8'), 'b', 'bundles are never the release\'s');
    // A mark that moved on (the work started) is not taken back by the token that wrote it.
    const again = await claimFolders({ ...folders, stateDir: path.join(dir, 'state/moved') }, 'e2');
    const { writeCreation } = await import('../../dist/operations/site-creation.js');
    await writeCreation(path.join(dir, 'state/moved'), { entry: 'e2', state: 'running', operation: 'co_x', claim: again });
    await releaseFolders({ stateDir: path.join(dir, 'state/moved') }, again);
    assert.equal(JSON.parse(await readFile(path.join(dir, 'state/moved/creation.json'), 'utf8')).state, 'running');
  });

  test('two identical creates at once in a project file: one registers; the winner keeps its mark', async () => {
    buckets.add(`${prefix}-twin`);
    const { core, runtime } = caller();
    try {
      const results = await Promise.allSettled([0, 1].map(() => core.sites.create({ site: 'twin', code: good, expect: { absent: true } })));
      const won = results.filter((r) => r.status === 'fulfilled');
      assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.reason?.coreError?.code ?? r.value?.state)));
      const done = await waitFor(core, 'twin', won[0].value.id);
      assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
      assert.equal(JSON.parse(await readFile(path.join(dir, 'state/twin/creation.json'), 'utf8')).operation, won[0].value.id);
    } finally {
      await closeCore(runtime);
    }
  });
});
