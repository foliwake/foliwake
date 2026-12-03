import '../isolate-ledger.js';
// Durable setup drafts (src/admin/drafts.ts), the site-ID rules and "Prepare
// storage" (src/admin/initialize.ts) through a REAL `foliwake admin` process.
//
// Part 1 (no bucket is contacted except a closed loopback port): create / get /
// update, two-tab conflicts, connection edits clearing checks, credential
// references only (secret values absent from draft files, responses and
// logs), discard / complete, finalize (happy path, idempotent repeat,
// duplicate ID, invalid configuration keeps the draft), restart of the
// isolated admin with an interrupted check reported as interrupted, and the
// session / CSRF / Origin / Host protections of every new route.
//
// Part 2 (local SeaweedFS 127.0.0.1:8333, fresh foliwake-test-* buckets the
// TEST creates and deletes): initialize refuses a missing bucket and creates
// nothing; initializes an existing fresh bucket with zero live pages; is
// idempotent; refuses a bucket bound to another site; the setup journey
// finalize → prepare storage → the normal preview job, recorded in the draft.
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { AwsClient } from 'aws4fetch';

import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { REPO, commitCode, gitInit } from '../publish/helpers.js';
import { deleteTestBucket, randomBucketName, s3Environment } from '../store/helpers.js';
import { installAdminPlugins, folderSite, request, signIn, startAdmin, tempProject, waitFor, writeConfig } from './helpers.js';

const SECRET_VALUE = 'SENTINEL-DRAFT-SECRET-91d4';
const ENV_VALUE = 'SENTINEL-DRAFT-ENVVALUE-3b7e';

/** A complete draft site for a temp project (relative paths), local-only frontend, local Markdown content. */
function draftSite(id, extra = {}) {
  return {
    id,
    code: { root: `./code-${id}`, repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `./content-${id}` } }],
    storage: { endpoint: 'http://127.0.0.1:9', bucket: `foliwake-test-draft-${id}` },
    stateDir: `./state-${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
    ...extra,
  };
}

async function draftFiles(dir) {
  try {
    return (await readdir(dir)).filter((n) => /^dr_[0-9a-f]{32}\.json$/.test(n));
  } catch {
    return [];
  }
}

describe('admin setup drafts (no storage)', () => {
  let project;
  let admin;
  let client;
  let draftsDir;
  let registry;
  const env = () => ({ FOLIWAKE_PLUGINS: registry, DRAFT_TEST_KEY: ENV_VALUE, DRAFT_TEST_SECRET: ENV_VALUE, FOLIWAKE_ADMIN_CHECK_TIMEOUT_MS: '30000' });
  const configRevision = async () => (await client.get('/api/project')).json.revision;

  before(async () => {
    project = await tempProject(['existing', 'my-website', 'second', 'restart', 'cached']);
    registry = await installAdminPlugins(project.dir);
    // A local-only Git checkout for the repository check.
    const code = path.join(project.dir, 'code-my-website');
    for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(code, sub), { recursive: true });
    gitInit(code);
    commitCode(code, 'initial code');
    await writeConfig(project.file, { version: 1, sites: [folderSite('existing')] });
    draftsDir = path.join(project.dir, '.foliwake.config.json.admin-drafts');
    admin = await startAdmin(project.file, { env: env() });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    if (project) await rm(project.dir, { recursive: true, force: true });
  });

  test('site-ID rules come from the server (the loader pattern), with plain rules', async () => {
    const res = await client.get('/api/site-id-rules');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.pattern, '^[a-z0-9][a-z0-9-]{0,39}$');
    assert.equal(res.json.minLength, 1);
    assert.equal(res.json.maxLength, 40);
    assert.equal(res.json.managedMaxLength, undefined, 'no installation addresses: no branch-host limit');
    assert.ok(res.json.rules.length >= 3);
    assert.ok(res.json.rules.some((r) => /unique/i.test(r)));
  });

  test('create, read, list and update a draft; the directory is 0700 and the file 0600', async () => {
    const created = await client.post('/api/drafts', { name: 'My website', site: { id: 'my-website' } });
    assert.equal(created.status, 201, created.text);
    const draft = created.json;
    assert.match(draft.id, /^dr_[0-9a-f]{32}$/);
    assert.match(draft.revision, /^sha256:[0-9a-f]{64}$/);
    assert.equal(draft.schema, 'admin-setup-draft/1');
    assert.equal(draft.stage, 'website');
    assert.equal(draft.name, 'My website');
    assert.deepEqual(draft.site, { id: 'my-website' });
    assert.equal(draft.finalized, null);
    assert.equal(draft.operation, null);

    assert.equal((await stat(draftsDir)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(draftsDir, `${draft.id}.json`))).mode & 0o777, 0o600);
    // The configuration file is untouched by drafts.
    assert.equal((await client.get('/api/project')).json.sites.length, 1);

    const read = await client.get(`/api/drafts/${draft.id}`);
    assert.equal(read.status, 200);
    assert.equal(read.json.revision, draft.revision);
    const list = await client.get('/api/drafts');
    assert.ok(list.json.drafts.some((d) => d.id === draft.id && d.siteId === 'my-website' && d.name === 'My website'));

    const updated = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, stage: 'content', site: draftSite('my-website') });
    assert.equal(updated.status, 200, updated.text);
    assert.notEqual(updated.json.revision, draft.revision);
    assert.equal(updated.json.stage, 'content');
    const file = JSON.parse(await readFile(path.join(draftsDir, `${draft.id}.json`), 'utf8'));
    assert.equal(file.revision, updated.json.revision);
    assert.deepEqual(file.site, draftSite('my-website'));

    assert.equal((await client.get('/api/drafts/dr_00000000000000000000000000000000')).json.error.code, 'DRAFT_UNKNOWN');
    assert.equal((await client.get('/api/drafts/not-a-draft')).status, 404);
    assert.equal((await client.put(`/api/drafts/${draft.id}`, { site: {} })).status, 400, 'revision is required');
  });

  test('two tabs: the second save with a stale revision gets 409 DRAFT_CONFLICT with the current revision', async () => {
    const { json: draft } = await client.post('/api/drafts', { name: 'Tabs', site: { id: 'second' } });
    const tabA = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, name: 'Tab A' });
    assert.equal(tabA.status, 200);
    const tabB = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, name: 'Tab B' });
    assert.equal(tabB.status, 409);
    assert.equal(tabB.json.error.code, 'DRAFT_CONFLICT');
    assert.equal(tabB.json.error.currentRevision, tabA.json.revision);
    assert.equal((await client.get(`/api/drafts/${draft.id}`)).json.name, 'Tab A', 'tab B overwrote nothing');
    // Concurrent writers with the same revision: exactly one wins.
    const results = await Promise.all(['x', 'y', 'z'].map((n) => client.put(`/api/drafts/${draft.id}`, { revision: tabA.json.revision, name: n })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
    await client.post(`/api/drafts/${draft.id}/discard`, {});
  });

  test('stage validation is the server’s: invalid and duplicate IDs are reported at the ID field', async () => {
    const { json: draft } = await client.post('/api/drafts', { name: 'Validate', site: { id: 'Bad_ID' } });
    const bad = await client.post(`/api/drafts/${draft.id}/validate`, { stage: 'website' });
    assert.equal(bad.status, 200);
    assert.equal(bad.json.valid, false);
    assert.ok(bad.json.fields.id, JSON.stringify(bad.json));
    const dup = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, site: { id: 'existing', liveHosts: ['dup.localhost'], previewBaseHost: 'preview.dup.localhost' } });
    const dupCheck = await client.post(`/api/drafts/${draft.id}/validate`, { stage: 'website' });
    assert.equal(dupCheck.json.valid, false);
    assert.match(dupCheck.json.fields.id ?? '', /used twice|already/, JSON.stringify(dupCheck.json));
    const ok = await client.put(`/api/drafts/${draft.id}`, { revision: dup.json.revision, site: { id: 'fresh-one', liveHosts: ['fresh-one.localhost'], previewBaseHost: 'preview.fresh-one.localhost' } });
    const okCheck = await client.post(`/api/drafts/${draft.id}/validate`, { stage: 'website' });
    assert.equal(okCheck.json.valid, true, JSON.stringify(okCheck.json));
    const all = await client.post(`/api/drafts/${draft.id}/validate`, { stage: 'all' });
    assert.equal(all.json.valid, false, 'other stages are still missing');
    await client.post(`/api/drafts/${draft.id}/discard`, { revision: ok.json.revision });
  });

  test('a repository check is stored with its settings digest; editing a connection field clears it, other edits keep it', async () => {
    const { json: created } = await client.post('/api/drafts', { name: 'Checks', site: draftSite('my-website') });
    const checked = await client.post(`/api/drafts/${created.id}/checks/repository`);
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.json.check.ok, true, JSON.stringify(checked.json));
    assert.equal(checked.json.check.stale, false);
    assert.match(checked.json.check.settingsDigest, /^sha256:/);
    const draft = checked.json.draft;
    assert.ok(draft.checks.repository);
    assert.equal(draft.lastOperation.kind, 'check:repository');
    assert.equal(draft.lastOperation.outcome, 'succeeded');
    assert.equal(draft.operation, null);
    // An unrelated edit (the name, another stage) keeps the result.
    const renamed = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, name: 'Renamed', site: { ...draftSite('my-website'), previewTokenEnv: 'MY_PREVIEW_TOKEN' } });
    assert.ok(renamed.json.checks.repository, 'kept');
    // A connection edit clears it.
    const edited = await client.put(`/api/drafts/${draft.id}`, { revision: renamed.json.revision, site: { ...draftSite('my-website'), code: { root: './code-second', repository: null } } });
    assert.equal(edited.json.checks.repository, undefined, 'cleared');
    // A check of a step that is not filled in is refused with its fields, and records nothing.
    const { json: empty } = await client.post('/api/drafts', { name: 'Empty', site: { id: 'empty-one' } });
    const refused = await client.post(`/api/drafts/${empty.id}/checks/storage-access`);
    assert.equal(refused.status, 422);
    assert.equal(refused.json.error.code, 'DRAFT_INCOMPLETE');
    assert.equal((await client.get(`/api/drafts/${empty.id}`)).json.revision, empty.revision);
    await client.post(`/api/drafts/${empty.id}/discard`, {});
    await client.post(`/api/drafts/${draft.id}/discard`, {});
  });

  test('credential references only: secret values are refused, never written, echoed or logged', async () => {
    const { json: draft } = await client.post('/api/drafts', { name: 'Secrets', site: { id: 'secret-site' } });
    const before = await readFile(path.join(draftsDir, `${draft.id}.json`), 'utf8');
    const attempts = [
      { ...draftSite('secret-site'), storage: { endpoint: 'http://127.0.0.1:9', bucket: 'foliwake-test-secret', accessKeyEnv: SECRET_VALUE, secretKeyEnv: 'OK_NAME' } },
      { ...draftSite('secret-site'), previewTokenEnv: `${SECRET_VALUE.toLowerCase()}` },
      { ...draftSite('secret-site'), sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './c' }, credentials: { token: `token ${SECRET_VALUE}` } }] },
      { ...draftSite('secret-site'), sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: `https://user:${SECRET_VALUE}@cms.example` } }] },
      { ...draftSite('secret-site'), cache: { purgeTokenEnv: SECRET_VALUE } },
    ];
    for (const site of attempts) {
      const res = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, site });
      assert.equal(res.status, 422, res.text);
      assert.equal(res.json.error.code, 'DRAFT_INVALID');
      assert.ok(Object.keys(res.json.error.fields).length > 0);
      assert.ok(!res.text.includes(SECRET_VALUE) && !res.text.includes(SECRET_VALUE.toLowerCase()), 'the response never repeats the value');
    }
    // A new draft with a secret is refused too and creates no file.
    const filesBefore = await draftFiles(draftsDir);
    const createdWithSecret = await client.post('/api/drafts', { site: attempts[0] });
    assert.equal(createdWithSecret.status, 422);
    assert.deepEqual(await draftFiles(draftsDir), filesBefore);
    assert.equal(await readFile(path.join(draftsDir, `${draft.id}.json`), 'utf8'), before, 'the draft file is unchanged');

    // Names are accepted; a storage check with names whose values are set never shows the values.
    const named = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, site: { ...draftSite('secret-site'), storage: { endpoint: 'http://127.0.0.1:9', bucket: 'foliwake-test-secret-site', accessKeyEnv: 'DRAFT_TEST_KEY', secretKeyEnv: 'DRAFT_TEST_SECRET' } } });
    assert.equal(named.status, 200, named.text);
    const check = await client.post(`/api/drafts/${draft.id}/checks/storage-access`);
    assert.equal(check.status, 200, check.text);
    assert.equal(check.json.check.ok, false, 'nothing listens on port 9');
    for (const text of [check.text, named.text, (await client.get(`/api/drafts/${draft.id}`)).text, (await client.get('/api/drafts')).text]) {
      assert.ok(!text.includes(ENV_VALUE) && !text.includes(SECRET_VALUE));
    }
    for (const name of await readdir(draftsDir, { recursive: true })) {
      const full = path.join(draftsDir, name);
      if (!(await stat(full)).isFile()) continue;
      const text = await readFile(full, 'utf8');
      assert.ok(!text.includes(ENV_VALUE) && !text.includes(SECRET_VALUE) && !text.includes(SECRET_VALUE.toLowerCase()), `${name} holds no secret`);
    }
    assert.ok(!admin.stdout.includes(SECRET_VALUE) && !admin.stderr.includes(SECRET_VALUE), 'logs');
    assert.ok(!admin.stdout.includes(ENV_VALUE) && !admin.stderr.includes(ENV_VALUE), 'logs');
    await client.post(`/api/drafts/${draft.id}/discard`, {});
  });

  test('discard moves the draft aside (never deleted); the configuration is unchanged', async () => {
    const revision = await configRevision();
    const { json: draft } = await client.post('/api/drafts', { name: 'Throwaway', site: { id: 'throwaway' } });
    const stale = await client.post(`/api/drafts/${draft.id}/discard`, { revision: 'sha256:0' });
    assert.equal(stale.status, 409);
    const res = await client.post(`/api/drafts/${draft.id}/discard`, { revision: draft.revision });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.state, 'discarded');
    assert.equal((await client.get(`/api/drafts/${draft.id}`)).status, 404);
    assert.ok(!(await client.get('/api/drafts')).json.drafts.some((d) => d.id === draft.id));
    const aside = await readdir(path.join(draftsDir, 'discarded'));
    assert.ok(aside.some((n) => n.startsWith(draft.id)), 'moved to discarded/');
    assert.equal(await configRevision(), revision);
  });

  test('finalize: invalid configuration keeps the draft; a valid one creates the site once; repeats return the earlier result; duplicate IDs are refused', async () => {
    const { json: incomplete } = await client.post('/api/drafts', { name: 'My website', site: { ...draftSite('my-website'), storage: undefined } });
    const refused = await client.post(`/api/drafts/${incomplete.id}/finalize`, { revision: incomplete.revision, configRevision: await configRevision() });
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.json.error.code, 'CONFIG_INVALID');
    assert.ok(refused.json.error.fields.storage, JSON.stringify(refused.json));
    const kept = await client.get(`/api/drafts/${incomplete.id}`);
    assert.equal(kept.status, 200, 'still resumable');
    assert.equal(kept.json.revision, incomplete.revision, 'unchanged');
    assert.equal(kept.json.finalized, null);
    assert.equal((await client.get('/api/project')).json.sites.length, 1);

    const fixed = await client.put(`/api/drafts/${incomplete.id}`, { revision: incomplete.revision, site: draftSite('my-website') });
    const staleDraft = await client.post(`/api/drafts/${incomplete.id}/finalize`, { revision: incomplete.revision, configRevision: await configRevision() });
    assert.equal(staleDraft.status, 409);
    assert.equal(staleDraft.json.error.code, 'DRAFT_CONFLICT');
    const staleConfig = await client.post(`/api/drafts/${incomplete.id}/finalize`, { revision: fixed.json.revision, configRevision: 'sha256:stale' });
    assert.equal(staleConfig.status, 409);
    assert.equal(staleConfig.json.error.code, 'CONFIG_CONFLICT');

    const done = await client.post(`/api/drafts/${incomplete.id}/finalize`, { revision: fixed.json.revision, configRevision: await configRevision() });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.repeated, false);
    assert.equal(done.json.result.siteId, 'my-website');
    assert.equal(done.json.draft.stage, 'preview');
    assert.equal(done.json.draft.finalized.siteId, 'my-website');
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    assert.deepEqual(config.sites.map((s) => s.id), ['existing', 'my-website']);
    assert.deepEqual(config.sites[1], draftSite('my-website'), 'exactly the draft entry');

    // Repeated (another tab, a retry after a lost response): the earlier result, no second site.
    const again = await client.post(`/api/drafts/${incomplete.id}/finalize`, { revision: fixed.json.revision, configRevision: done.json.result.configRevision });
    assert.equal(again.status, 200);
    assert.equal(again.json.repeated, true);
    assert.equal(again.json.result.configRevision, done.json.result.configRevision);
    assert.equal(JSON.parse(await readFile(project.file, 'utf8')).sites.length, 2);
    // A finalized draft no longer changes its site.
    const edit = await client.put(`/api/drafts/${incomplete.id}`, { revision: done.json.draft.revision, site: draftSite('my-website', { previewTokenEnv: 'OTHER' }) });
    assert.equal(edit.status, 409);
    assert.equal(edit.json.error.code, 'DRAFT_FINALIZED');

    // Another draft with an existing ID (different entry): refused server-side, draft kept.
    for (const id of ['my-website', 'existing']) {
      const { json: dup } = await client.post('/api/drafts', { name: 'Duplicate', site: draftSite(id, { stateDir: `./state-dup-${id}`, storage: { endpoint: 'http://127.0.0.1:9', bucket: `foliwake-test-dup-${id}` }, liveHosts: [`dup-${id}.localhost`], previewBaseHost: `preview.dup-${id}.localhost` }) });
      const res = await client.post(`/api/drafts/${dup.id}/finalize`, { revision: dup.revision, configRevision: await configRevision() });
      assert.equal(res.status, 422, res.text);
      assert.ok(res.json.error.fields.id, JSON.stringify(res.json));
      assert.equal((await client.get(`/api/drafts/${dup.id}`)).json.finalized, null);
      await client.post(`/api/drafts/${dup.id}/discard`, {});
    }
    assert.equal(JSON.parse(await readFile(project.file, 'utf8')).sites.length, 2);

    // Complete: moved to completed/, the site stays.
    const completed = await client.post(`/api/drafts/${incomplete.id}/complete`, {});
    assert.equal(completed.status, 200, completed.text);
    assert.equal(completed.json.siteId, 'my-website');
    assert.ok((await readdir(path.join(draftsDir, 'completed'))).some((n) => n.startsWith(incomplete.id)));
    assert.equal((await client.get('/api/project')).json.sites.length, 2);
  });

  test('cache purge token reference: a NAME is accepted, saved in the draft and written by finalize; a value is refused; the site reports where its token comes from', async () => {
    const { json: draft } = await client.post('/api/drafts', { name: 'Cached', site: { id: 'cached' } });
    const value = `purge ${SECRET_VALUE}`;
    const refused = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, site: draftSite('cached', { cache: { purgeTokenEnv: value } }) });
    assert.equal(refused.status, 422, refused.text);
    assert.equal(refused.json.error.code, 'DRAFT_INVALID');
    assert.ok(refused.json.error.fields['cache.purgeTokenEnv'], JSON.stringify(refused.json));
    assert.ok(!refused.text.includes(SECRET_VALUE), 'the value is never repeated');
    assert.ok(!(await readFile(path.join(draftsDir, `${draft.id}.json`), 'utf8')).includes(SECRET_VALUE), 'never saved');

    const named = await client.put(`/api/drafts/${draft.id}`, { revision: draft.revision, site: draftSite('cached', { cache: { purgeTokenEnv: 'CACHED_PURGE_TOKEN' } }) });
    assert.equal(named.status, 200, named.text);
    assert.deepEqual((await client.get(`/api/drafts/${draft.id}`)).json.site.cache, { purgeTokenEnv: 'CACHED_PURGE_TOKEN' }, 'persisted');
    assert.deepEqual(JSON.parse(await readFile(path.join(draftsDir, `${draft.id}.json`), 'utf8')).site.cache, { purgeTokenEnv: 'CACHED_PURGE_TOKEN' });
    const hosting = await client.post(`/api/drafts/${draft.id}/validate`, { stage: 'hosting' });
    assert.equal(hosting.status, 200, hosting.text);
    assert.equal(hosting.json.fields['cache.purgeTokenEnv'], undefined, JSON.stringify(hosting.json));

    const done = await client.post(`/api/drafts/${draft.id}/finalize`, { revision: named.json.revision, configRevision: await configRevision() });
    assert.equal(done.status, 200, done.text);
    const entry = JSON.parse(await readFile(project.file, 'utf8')).sites.find((s) => s.id === 'cached');
    assert.deepEqual(entry, draftSite('cached', { cache: { purgeTokenEnv: 'CACHED_PURGE_TOKEN' } }), 'finalize writes the reference');

    // SiteView.cachePurgeToken mirrors the engine's purger: variable → generated token file → none (never the token).
    const cached = await client.get('/api/sites/cached');
    assert.equal(cached.json.cachePurgeToken, 'variable');
    assert.deepEqual(cached.json.credentials.purgeToken, { env: 'CACHED_PURGE_TOKEN', status: 'missing' });
    assert.equal((await client.get('/api/sites/existing')).json.cachePurgeToken, 'none');
    const token = 'SENTINEL-GENERATED-PURGE-TOKEN-0c1d';
    await mkdir(path.join(project.dir, 'state-existing', 'cache'), { recursive: true });
    await writeFile(path.join(project.dir, 'state-existing', 'cache', 'purge-token'), `${token}\n`, { mode: 0o600 });
    try {
      const existing = await client.get('/api/sites/existing');
      assert.equal(existing.json.cachePurgeToken, 'generated-file');
      assert.ok(!existing.text.includes(token), 'the token is never returned');
    } finally {
      await rm(path.join(project.dir, 'state-existing', 'cache'), { recursive: true, force: true });
    }
    await client.post(`/api/drafts/${draft.id}/complete`, {});
  });

  test('restart of the isolated admin: the draft resumes and an interrupted check is reported as interrupted, never as succeeded', async () => {
    const { json: draft } = await client.post('/api/drafts', {
      name: 'Restart',
      stage: 'content',
      site: { ...draftSite('restart'), sources: [{ id: 'slow', plugin: 'fixture-hang', owns: ['/'], settings: { marker: './restart-marker.txt' } }] },
    });
    const pending = client.post(`/api/drafts/${draft.id}/checks/source/slow`).catch(() => null);
    const file = path.join(draftsDir, `${draft.id}.json`);
    await waitFor(async () => JSON.parse(await readFile(file, 'utf8')).operation?.kind === 'check:source:slow', 'check recorded as running', 10000);
    const running = await client.get(`/api/drafts/${draft.id}`);
    assert.equal(running.json.operation.kind, 'check:source:slow');
    assert.equal(running.json.operation.state, 'running');
    const conflicting = await client.post(`/api/drafts/${draft.id}/checks/source/slow`);
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.json.error.code, 'DRAFT_BUSY');

    // Kill the admin process (no graceful end), then start it again on the same configuration.
    admin.child.kill('SIGKILL');
    await admin.stop();
    await pending;
    admin = await startAdmin(project.file, { env: env() });
    client = await signIn(admin);

    const resumed = await client.get(`/api/drafts/${draft.id}`);
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(resumed.json.name, 'Restart');
    assert.equal(resumed.json.stage, 'content');
    assert.equal(resumed.json.operation, null);
    assert.equal(resumed.json.lastOperation.kind, 'check:source:slow');
    assert.equal(resumed.json.lastOperation.outcome, 'interrupted');
    assert.equal(resumed.json.lastOperation.code, 'OPERATION_INTERRUPTED');
    assert.equal(resumed.json.checks['source:slow'], undefined, 'no result was invented');
    assert.ok((await client.get('/api/drafts')).json.drafts.some((d) => d.id === draft.id && d.lastOperation?.outcome === 'interrupted'));
    // Editing resumes; the interrupted outcome is then recorded in the file.
    const edited = await client.put(`/api/drafts/${draft.id}`, { revision: resumed.json.revision, stage: 'frontend' });
    assert.equal(edited.status, 200, edited.text);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.operation, null);
    assert.equal(stored.lastOperation.outcome, 'interrupted');
    await client.post(`/api/drafts/${draft.id}/discard`, {});
  });

  test('every draft route needs the session; mutations need the CSRF header and the same Origin; other hosts are refused', async () => {
    const { json: draft } = await client.post('/api/drafts', { name: 'Protected', site: { id: 'protected' } });
    const routes = [
      ['GET', '/api/drafts'],
      ['GET', `/api/drafts/${draft.id}`],
      ['GET', '/api/site-id-rules'],
      ['POST', '/api/drafts'],
      ['PUT', `/api/drafts/${draft.id}`],
      ['POST', `/api/drafts/${draft.id}/discard`],
      ['POST', `/api/drafts/${draft.id}/finalize`],
      ['POST', `/api/drafts/${draft.id}/checks/repository`],
      ['POST', `/api/drafts/${draft.id}/preview`],
      ['POST', '/api/sites/existing/initialize'],
    ];
    for (const [method, p] of routes) {
      const anonymous = await request(admin, { method, path: p, body: method === 'GET' ? undefined : { revision: draft.revision }, headers: { Origin: admin.origin } });
      assert.equal(anonymous.status, 401, `${method} ${p}`);
      assert.equal(anonymous.json.error.code, 'UNAUTHENTICATED');
      const host = await request(admin, { method, path: p, host: `evil.example:${admin.port}`, headers: { Cookie: client.cookie } });
      assert.equal(host.status, 421, `${method} ${p}`);
      if (method === 'GET') continue;
      const noCsrf = await request(admin, { method, path: p, body: { revision: draft.revision }, headers: { Cookie: client.cookie, Origin: admin.origin } });
      assert.equal(noCsrf.status, 403, `${method} ${p}`);
      assert.equal(noCsrf.json.error.code, 'CSRF');
      const crossOrigin = await request(admin, { method, path: p, body: { revision: draft.revision }, headers: { Cookie: client.cookie, Origin: 'http://evil.example', 'X-Foliwake-CSRF': client.csrf } });
      assert.equal(crossOrigin.status, 403, `${method} ${p}`);
      assert.equal(crossOrigin.json.error.code, 'ORIGIN_REJECTED');
    }
    // Nothing above changed the draft.
    assert.equal((await client.get(`/api/drafts/${draft.id}`)).json.revision, draft.revision);
    await client.post(`/api/drafts/${draft.id}/discard`, {});
  });
});

describe('admin setup drafts: --drafts-dir and FOLIWAKE_ADMIN_DRAFTS_DIR', () => {
  test('the option wins over the environment; the default is next to the configuration', async () => {
    const project = await tempProject(['x']);
    await writeConfig(project.file, { version: 1, sites: [folderSite('x')] });
    const fromEnv = path.join(project.dir, 'env-drafts');
    const fromOption = path.join(project.dir, 'option-drafts');
    const admins = [];
    try {
      const a = await startAdmin(project.file, { env: { FOLIWAKE_ADMIN_DRAFTS_DIR: fromEnv } });
      admins.push(a);
      const ca = await signIn(a);
      const d1 = await ca.post('/api/drafts', { site: { id: 'one' } });
      assert.equal(d1.status, 201);
      assert.deepEqual(await draftFiles(fromEnv), [`${d1.json.id}.json`]);
      const b = await startAdmin(project.file, { env: { FOLIWAKE_ADMIN_DRAFTS_DIR: fromEnv }, args: ['--drafts-dir', fromOption] });
      admins.push(b);
      const cb = await signIn(b);
      const d2 = await cb.post('/api/drafts', { site: { id: 'two' } });
      assert.deepEqual(await draftFiles(fromOption), [`${d2.json.id}.json`]);
      assert.equal((await cb.get('/api/drafts')).json.drafts.length, 1, 'separate directories');
      assert.equal((await stat(fromOption)).mode & 0o777, 0o700);
    } finally {
      for (const a of admins) await a.stop();
      await rm(project.dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- with local SeaweedFS

const s3 = await s3Environment();

async function listKeys(config, bucket) {
  const client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: config.region, retries: 0 });
  const url = new URL(`${config.endpoint.replace(/\/+$/, '')}/${bucket}`);
  url.searchParams.set('list-type', '2');
  const res = await fetch(await client.sign(url.toString(), { method: 'GET' }));
  const xml = await res.text();
  if (res.status === 404) return null;
  assert.equal(res.status, 200, xml.slice(0, 200));
  return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((m) => m[1]).sort();
}

/** A site folder pair: a committed Git frontend (the repository's own components) and Markdown content. */
async function siteFolders(dir, id) {
  const code = path.join(dir, `code-${id}`);
  await mkdir(code, { recursive: true });
  for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(code, sub), { recursive: true });
  gitInit(code);
  commitCode(code, `site ${id}`);
  const content = path.join(dir, `content-${id}`);
  await mkdir(content, { recursive: true });
  await writeFile(path.join(content, 'index.md'), '---\nid: home\npath: /\ntitle: My website\n---\n\n# My website\n\nA first page.\n');
}

describe('admin "Prepare storage" (initialize) and the setup preview (SeaweedFS)', { skip: s3.skip }, () => {
  let project;
  let admin;
  let client;
  const buckets = [];
  const site = (id, bucket) => ({ ...draftSite(id), storage: { endpoint: s3.config.endpoint, bucket } });

  before(async () => {
    if (s3.unreachable) throw new Error(s3.unreachable);
    project = await tempProject([]);
    for (const id of ['init-me', 'foreign', 'fresh']) await siteFolders(project.dir, id);
    buckets.push(randomBucketName(), randomBucketName(), randomBucketName());
    await writeConfig(project.file, { version: 1, sites: [site('init-me', buckets[0]), site('foreign', buckets[1])] });
    // `foreign`: an existing bucket bound to another site.
    await ensureBucket(createS3Store({ ...s3.config, bucket: buckets[1] }));
    await createS3Store({ ...s3.config, bucket: buckets[1] }).putCreateOnly('site.json', Buffer.from(JSON.stringify({ schema: 'site-binding/1', site: 'someone-else', storage_target: 'x', created_at: '2026-10-25T00:00:00Z', adopted: false })), 'application/json');
    admin = await startAdmin(project.file, { env: { FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    client = await signIn(admin);
  });

  after(async () => {
    await admin?.stop();
    for (const bucket of buckets) await deleteTestBucket({ ...s3.config, bucket }).catch(() => {});
    if (project) await rm(project.dir, { recursive: true, force: true });
  });

  test('a missing bucket is an error and nothing is created; an existing fresh bucket is initialized with zero live pages; a second call is idempotent', async () => {
    const missing = await client.post('/api/sites/init-me/initialize');
    assert.equal(missing.status, 422, missing.text);
    assert.equal(missing.json.error.code, 'STORAGE_BUCKET_MISSING');
    assert.equal(await listKeys(s3.config, buckets[0]), null, 'bucket still absent');
    await assert.rejects(stat(path.join(project.dir, 'state-init-me', 'site.json')), 'no state binding written');

    await ensureBucket(createS3Store({ ...s3.config, bucket: buckets[0] })); // the TEST creates it
    const done = await client.post('/api/sites/init-me/initialize');
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.state, 'initialized');
    assert.equal(done.json.livePages, 0);
    assert.equal(done.json.generation, 1);
    const store = createS3Store({ ...s3.config, bucket: buckets[0] });
    const live = JSON.parse((await store.get('refs/live.json')).body.toString('utf8'));
    const release = JSON.parse((await store.get(`site-releases/${live.site_release}.json`)).body.toString('utf8'));
    const content = JSON.parse((await store.get(`content-releases/${release.content_release}.json`)).body.toString('utf8'));
    assert.deepEqual(content.entries, {}, 'live has zero pages');
    assert.equal((await store.get('refs/preview.json')).status, 'missing', 'no preview was prepared');
    const keys = await listKeys(s3.config, buckets[0]);

    const again = await client.post('/api/sites/init-me/initialize');
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.state, 'already-initialized');
    assert.deepEqual(await listKeys(s3.config, buckets[0]), keys, 'nothing written by the repeat');
  });

  test('a bucket bound to another site is refused with the binding code and never adopted', async () => {
    const before = await listKeys(s3.config, buckets[1]);
    const res = await client.post('/api/sites/foreign/initialize');
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.error.code, 'SITE_BINDING_CONFLICT');
    assert.deepEqual(await listKeys(s3.config, buckets[1]), before);
  });

  test('setup journey: finalize → prepare storage → the normal preview job; recorded in the draft; live stays at zero pages', async () => {
    const { json: draft } = await client.post('/api/drafts', { name: 'My website', site: site('fresh', buckets[2]) });
    const missingCheck = await client.post(`/api/drafts/${draft.id}/checks/storage-access`);
    assert.equal(missingCheck.json.check.ok, false);
    assert.equal(await listKeys(s3.config, buckets[2]), null, 'the storage check never creates the bucket');
    await ensureBucket(createS3Store({ ...s3.config, bucket: buckets[2] })); // the TEST creates the existing bucket
    const freshCheck = await client.post(`/api/drafts/${draft.id}/checks/storage-access`);
    assert.equal(freshCheck.status, 200, freshCheck.text);
    assert.equal(freshCheck.json.check.ok, true, JSON.stringify(freshCheck.json.check));
    assert.equal(freshCheck.json.check.items.find((i) => i.name === 'Binding').ok, true);
    assert.deepEqual(await listKeys(s3.config, buckets[2]), [], 'read-only: nothing written');
    const finalized = await client.post(`/api/drafts/${draft.id}/finalize`, { revision: freshCheck.json.draft.revision, configRevision: (await client.get('/api/project')).json.revision });
    assert.equal(finalized.status, 200, finalized.text);

    const early = await client.post(`/api/drafts/${draft.id}/preview`, {});
    assert.equal(early.status, 202, early.text);
    // Without initialization the engine refuses the preview; the draft records the real failure.
    let job = early.json.job;
    await waitFor(async () => (job = (await client.get(`/api/sites/fresh/operations/${job.id}`)).json).state !== 'running', 'preview job ends', 30000);
    assert.equal(job.state, 'failed');
    const afterFailed = await client.get(`/api/drafts/${draft.id}`);
    assert.equal(afterFailed.json.lastOperation.kind, 'preview');
    assert.equal(afterFailed.json.lastOperation.outcome, 'failed');
    assert.equal(afterFailed.json.lastOperation.code, job.code);
    assert.equal((await createS3Store({ ...s3.config, bucket: buckets[2] }).get('refs/preview.json')).status, 'missing');

    const prepared = await client.post('/api/sites/fresh/initialize');
    assert.equal(prepared.status, 200, prepared.text);
    const recorded = await client.get(`/api/drafts/${draft.id}`);
    assert.equal(recorded.json.storage.state, 'initialized');
    assert.equal(recorded.json.lastOperation.kind, 'initialize');
    assert.equal(recorded.json.lastOperation.outcome, 'succeeded');

    const started = await client.post(`/api/drafts/${draft.id}/preview`, {});
    assert.equal(started.status, 202, started.text);
    assert.equal(started.json.draft.operation.kind, 'preview');
    job = started.json.job;
    await waitFor(async () => (job = (await client.get(`/api/sites/fresh/operations/${job.id}`)).json).state !== 'running', 'preview job ends', 60000);
    assert.equal(job.state, 'succeeded', JSON.stringify(job));
    assert.ok(job.progress.some((p) => p.id === 'ready'));
    const finished = await client.get(`/api/drafts/${draft.id}`);
    assert.equal(finished.json.operation, null);
    assert.equal(finished.json.lastOperation.outcome, 'succeeded');
    const release = await client.get('/api/sites/fresh/release');
    assert.equal(release.status, 200, release.text);
    assert.ok(release.json.preview, 'a preview exists');
    const store = createS3Store({ ...s3.config, bucket: buckets[2] });
    const live = JSON.parse((await store.get('refs/live.json')).body.toString('utf8'));
    const sr = JSON.parse((await store.get(`site-releases/${live.site_release}.json`)).body.toString('utf8'));
    assert.deepEqual(JSON.parse((await store.get(`content-releases/${sr.content_release}.json`)).body.toString('utf8')).entries, {}, 'live still has zero pages');
  });
});
