// Pushed preview against races and retries: who may bring code, the preview
// expectation at the commit, pushes serialized through their selection, retry keys over the
// whole push, concurrent previews with code, and bundles that never pile up.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller } from '../../dist/core/index.js';
import { executorOf } from '../../dist/core/operations/executor-of.js';
import { createS3Store } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { createWorkspace } from '../integration/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { asRole, coreErrorOf } from './helpers.js';
import { cliModule } from '../helpers/cli-package.js';

const run = promisify(execFile);
const store = localStoreConfig();
const prefix = `foliwake-test-pr${randomBytes(3).toString('hex')}`;
const admin = asRole('acme', 'admin');
const author = asRole('acme', 'author');
const page = (id, body) => Buffer.from(`---\nid: ${id}\npath: /${id === 'home' ? '' : id}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`).toString('base64');
const pages = (n, body = 'x') => Array.from({ length: n }, (_, i) => ({ path: i === 0 ? 'index.md' : `p${i}.md`, data: page(i === 0 ? 'home' : `p${i}`, body) }));

describe('pushes and previews under races and retries', { timeout: 240_000, skip: SKIP_STORE }, () => {
  let dir;
  let runtime;
  let core;
  let code;
  const wait = (operation, caller = core) => caller.operations.wait({ site: operation.site, id: operation.id, until: 'commit', timeoutMs: 60_000 });
  const selected = async () => (await core.sources.list({ site: 'race' })).sources[0].selected;
  const selected_ = async () => (await core.sources.list({ site: 'race' })).sources[0].selected?.snapshot ?? null;
  const bundles = async () => (await readdir(path.join(dir, 'state/race/preview-code/creation')).catch(() => [])).filter((name) => name.endsWith('.bundle'));

  before(async () => {
    process.env.PR_TEST_ACCESS_KEY = store.accessKeyId;
    process.env.PR_TEST_SECRET_KEY = store.secretAccessKey;
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-races-'));
    const file = path.join(dir, 'foliwake.config.json');
    const provisioning = { sitesDir: 'sites', stateDir: 'state', storage: { endpoint: store.endpoint, region: store.region, bucket: `${prefix}-{site}`, accessKeyEnv: 'PR_TEST_ACCESS_KEY', secretKeyEnv: 'PR_TEST_SECRET_KEY', createBucket: true } };
    await writeFile(file, `${JSON.stringify({ version: 1, addresses: { liveDomain: 'live.test', previewDomain: 'preview.test', scheme: 'http' }, sites: [], provisioning }, null, 2)}\n`);
    const workspace = await createWorkspace();
    try {
      const bundleFile = path.join(dir, 'p.bundle');
      await run('git', ['bundle', 'create', '--quiet', bundleFile, 'HEAD'], { cwd: workspace.cwd });
      code = { bundle: (await readFile(bundleFile)).toString('base64'), commit: await workspace.git('rev-parse', 'HEAD') };
    } finally {
      await workspace.remove();
    }
    runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
    core = createCaller(runtime, { grant: admin });
    assert.equal((await wait(await core.sites.create({ site: 'race', code, expect: { absent: true } }))).state, 'succeeded');
    assert.equal((await wait(await core.sources.push({ site: 'race', source: 'content', files: pages(1), expect: { selected: null } }))).state, 'succeeded');
  });
  after(async () => {
    await closeCore(runtime);
    await deleteTestBucket({ ...store, bucket: `${prefix}-race` }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  test('an author may preview but not bring code: refused at the request, and again when a queued one runs', async () => {
    const authored = createCaller(runtime, { grant: author });
    assert.equal((await coreErrorOf(authored.channels.preview({ site: 'race', pages: null, expect: { preview: null }, code }))).coreError.code, 'ROLE_FORBIDS');
    // Accepted behind the procedure's back: the executor's own check refuses it before any work.
    const site = (await runtime.sites()).find((candidate) => candidate.id === 'race');
    const accepted = await executorOf(runtime).submit({ runtime, grant: author, site, kind: 'preview', input: { site: 'race', pages: null, expect: { preview: null }, code: { commit: code.commit, bundleSha256: 'a'.repeat(64) } }, idempotencyKey: null });
    const finished = await wait(accepted);
    assert.equal(finished.state, 'failed');
    assert.equal(finished.error.code, 'ROLE_FORBIDS');
  });

  test('pushes are one at a time through their selection: two with the same expectation, one wins and its files are selected', async () => {
    const before = (await selected()).snapshot;
    const results = await Promise.allSettled([core.sources.push({ site: 'race', source: 'content', files: pages(2, 'two'), expect: { selected: before } }), core.sources.push({ site: 'race', source: 'content', files: pages(4, 'four'), expect: { selected: before } })]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    assert.equal(won.length, 1, JSON.stringify(results.map((r) => r.reason?.coreError?.code ?? r.value?.state)));
    assert.ok(['PUSH_SELECTION_CHANGED', 'PUSH_BUSY'].includes(lost[0].reason.coreError.code), lost[0].reason.coreError.code);
    const winner = await wait(won[0].value);
    assert.equal(winner.state, 'succeeded');
    assert.equal((await selected()).items, results[0].status === 'fulfilled' ? 2 : 4, "the winner's files, not the loser's");
  });

  test("a retry key stands for the whole push: the same request answers its sync again, other files conflict and change nothing", async () => {
    const before = (await selected()).snapshot;
    const request = { site: 'race', source: 'content', files: pages(3, 'keyed'), expect: { selected: before }, idempotencyKey: 'push-key-0001' };
    const first = await core.sources.push(request);
    assert.equal((await wait(first)).state, 'succeeded');
    const current = await readlink(path.join(dir, 'state/race/pushed/content/current'));
    const again = await core.sources.push({ ...request, expect: { selected: (await selected()).snapshot } });
    assert.equal(again.id, first.id);
    assert.equal((await coreErrorOf(core.sources.push({ ...request, files: pages(5, 'other') }))).coreError.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await readlink(path.join(dir, 'state/race/pushed/content/current')), current, 'nothing was written');
  });

  test('a push waits for no sync, and replaces nothing a running sync reads: refused while one is unfinished; versions are immutable and pruned only when none reads them', async () => {
    const base = path.join(dir, 'state/race/pushed/content');
    const before = await readlink(path.join(base, 'current'));
    // A sync of this source that has not finished (as one that runs longer than any request).
    const { openOperationTable } = await import('../../dist/core/operations/table.js');
    const table = await openOperationTable((await runtime.siteSettings('race')).dbPath);
    let row;
    try {
      row = table.accept({ kind: 'sync', org: 'acme', site: 'race', input: { site: 'race', target: { source: 'content' } }, principal: 'x', idempotencyKey: null, requestHash: 'x', leaseUntil: Date.now() + 3_600_000, now: new Date() });
    } finally {
      table.close();
    }
    const selected = (await (await import('../../dist/sources/snapshots.js')).readSelection({ stateDir: path.join(dir, 'state/race') }, 'content'))?.snapshot ?? null;
    const busy = (await coreErrorOf(core.sources.push({ site: 'race', source: 'content', files: pages(2, 'later'), expect: { selected } }))).coreError;
    assert.deepEqual([busy.code, busy.category, busy.retryable], ['PUSH_BUSY', 'busy', true], 'a busy push may be tried again');
    assert.equal(await readlink(path.join(base, 'current')), before, 'the version the running sync reads is still current');
    assert.ok((await readdir(base)).includes(before), 'and still there');
    await core.operations.cancel({ site: 'race', id: row.row.operation.id });
    // Same files twice: one immutable version, reused; older ones pruned once no sync reads them.
    const files = pages(2, 'same');
    const one = await wait(await core.sources.push({ site: 'race', source: 'content', files, expect: { selected: (await selected_()) } }));
    assert.equal(one.state, 'succeeded', JSON.stringify(one.error));
    const version = await readlink(path.join(base, 'current'));
    assert.match(version, /^c-[0-9a-f]{64}$/);
    const two = await wait(await core.sources.push({ site: 'race', source: 'content', files, expect: { selected: (await selected_()) } }));
    assert.equal(two.state, 'succeeded', JSON.stringify(two.error));
    assert.equal(await readlink(path.join(base, 'current')), version, 'the same files are the same version');
    assert.deepEqual((await readdir(base)).filter((name) => name.startsWith('c-') || name.startsWith('v-')), [version], 'older versions pruned, the current one kept');
  });

  test('the preview expectation holds at the commit: a preview that moved on while this one was built is not overwritten', async () => {
    // A real preview first, so the one this test moves can be put back.
    const first = await wait(await core.channels.preview({ site: 'race', pages: null, expect: { preview: (await core.sites.status({ site: 'race' })).preview?.site_release ?? null } }));
    assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
    const seen = first.result.siteRelease;
    const s3 = createS3Store({ ...store, bucket: `${prefix}-race` });
    const original = await s3.get('refs/preview.json');
    // Another preview commits right before this one's CAS (the store's ref changes under it).
    const racing = {
      ...runtime,
      runContent: (siteId, request) => runtime.runContent(siteId, {
        ...request,
        precommit: async (context) => {
          const s3 = createS3Store({ ...store, bucket: `${prefix}-race` });
          const ref = await s3.get('refs/preview.json');
          const other = { schema: 'site-ref/1', site: 'race', channel: 'preview', generation: 99, site_release: `sr_${'f'.repeat(32)}`, operation: 'op_x', committed_at: new Date().toISOString() };
          if (ref.status === 'ok') await s3.putIfMatch('refs/preview.json', Buffer.from(JSON.stringify(other)), ref.token);
          else await s3.putCreateOnly('refs/preview.json', Buffer.from(JSON.stringify(other)), 'application/json');
          return request.precommit(context);
        },
      }),
    };
    const caller = createCaller(racing, { grant: admin });
    const finished = await wait(await caller.channels.preview({ site: 'race', pages: null, expect: { preview: seen } }), caller);
    assert.equal(finished.state, 'failed', JSON.stringify(finished.result));
    assert.equal(finished.error.code, 'PREVIEW_CHANGED');
    const ref = JSON.parse((await createS3Store({ ...store, bucket: `${prefix}-race` }).get('refs/preview.json')).body.toString('utf8'));
    assert.equal(ref.site_release, `sr_${'f'.repeat(32)}`, 'the other preview stays');
    await closeCore(racing);
    // Back to the real preview for the next test.
    const now = await s3.get('refs/preview.json');
    assert.equal(original.status, 'ok');
    await s3.putIfMatch('refs/preview.json', original.body, now.token);
  });

  test('concurrent previews with code share no checkout; bundles are reclaimed: after refusals, retries and a crash', async () => {
    // A bundle a crashed request left behind: reclaimed by the next request of the site.
    await mkdir(path.join(dir, 'state/race/preview-code/creation'), { recursive: true });
    await writeFile(path.join(dir, 'state/race/preview-code/creation', `${'b'.repeat(64)}.bundle`), 'stale');
    const status = await core.sites.status({ site: 'race' });
    const results = await Promise.all([0, 1].map(async () => wait(await core.channels.preview({ site: 'race', pages: null, expect: { preview: status.preview?.site_release ?? null }, code }))));
    for (const result of results) assert.ok(result.state === 'succeeded' || result.error?.code === 'PREVIEW_CHANGED', JSON.stringify(result.error));
    assert.ok(results.some((result) => result.state === 'succeeded'));
    assert.deepEqual(await bundles(), [], 'no bundle stays: neither the crashed one nor those of finished previews');
    // A refused request (a preview that moved on, with a retry key) and its repetition leave none either.
    const request = { site: 'race', pages: null, expect: { preview: null }, code, idempotencyKey: 'preview-key-01' };
    const refused = await wait(await core.channels.preview(request));
    assert.equal(refused.error.code, 'PREVIEW_CHANGED');
    assert.equal((await core.channels.preview(request)).id, refused.id);
    assert.deepEqual(await bundles(), []);
    assert.deepEqual((await readdir(path.join(dir, 'sites/race'))).filter((name) => name.includes('staging')), []);
  });

  test('two previews of the same code: one refused at once does not delete the bundle the other has still to read', async () => {
    const live = (await core.sites.status({ site: 'race' })).preview?.site_release ?? null;
    const [stale, good] = await Promise.all([
      core.channels.preview({ site: 'race', pages: null, expect: { preview: `sr_${'0'.repeat(32)}` }, code }),
      core.channels.preview({ site: 'race', pages: null, expect: { preview: live }, code }),
    ]);
    assert.equal((await wait(stale)).error?.code, 'PREVIEW_CHANGED');
    const done = await wait(good);
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    assert.deepEqual(await bundles(), []);
  });

  test('the CLI tries a busy push again with a growing pause, and gives up after its limit; other refusals at once', async () => {
    const { whileBusy } = await cliModule('project-preview.js');
    const busy = Object.assign(new Error('busy'), { coreError: { code: 'PUSH_BUSY', category: 'busy', retryable: true } });
    const pauses = [];
    let calls = 0;
    let told = 0;
    const answer = await whileBusy(async () => {
      calls += 1;
      if (calls < 4) throw busy;
      return 'pushed';
    }, { sleep: async (ms) => pauses.push(ms), onWait: () => (told += 1) });
    assert.equal(answer, 'pushed');
    assert.deepEqual(pauses, [1000, 2000, 4000]);
    assert.equal(told, 1, 'said once that it waits');
    await assert.rejects(whileBusy(async () => { throw busy; }, { limitMs: 2500, sleep: async () => {} }), (error) => error === busy);
    const refused = Object.assign(new Error('no'), { coreError: { code: 'PUSH_SELECTION_CHANGED', category: 'conflict', retryable: false } });
    let once = 0;
    await assert.rejects(whileBusy(async () => { once += 1; throw refused; }, { sleep: async () => {} }), (error) => error === refused);
    assert.equal(once, 1);
  });
});
