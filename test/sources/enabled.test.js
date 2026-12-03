// core sources.disable / sources.enable: one source switched off and on in a site kept in a project file
// and in one kept in the site database. The same state again is `unchanged`; a stale revision, an unknown
// source and a local folder are refused; a disabled source is refused by a sync that names it and still
// owns its paths; its stale latest sync does not block a preview of every page; grants are checked.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { refuseStalePages } from '../../dist/sources/snapshots.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';
import { removeDir, tempDir } from './helpers.js';

const dirs = [];
after(async () => {
  closeSiteStores();
  await Promise.all(dirs.map(removeDir));
});

const docs = {
  id: 'docs',
  plugin: 'git-markdown',
  owns: ['/docs'],
  settings: { repository: 'https://github.com/acme/docs', branch: 'main' },
};

/** A local project whose file lists one site: a working folder and a snapshot source. */
async function fileProject() {
  const dir = await tempDir('source-enabled');
  dirs.push(dir);
  await mkdir(path.join(dir, 'content'), { recursive: true });
  const site = {
    id: 'a',
    code: { root: '.', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } }, docs],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, `${JSON.stringify({ version: 1, sites: [site] }, null, 2)}\n`);
  return { file, runtime: createCliRuntime({ configFile: file, contentFolder: null, debug: false }) };
}

const failureOf = (promise) =>
  promise.then(
    () => assert.fail('expected a refusal'),
    (error) => error.coreError,
  );

const docsEntry = async (file) => JSON.parse(await readFile(file, 'utf8')).sites[0].sources[1];

test('a file site: disabled, again unchanged, enabled again with the flag removed', async () => {
  const { file, runtime } = await fileProject();
  const core = createOperatorCaller(runtime);
  const disabled = await core.sources.disable({ site: 'a', source: 'docs' });
  assert.deepEqual([disabled.enabled, disabled.unchanged, disabled.selected], [false, false, null]);
  assert.match(disabled.revision, /^sha256:/);
  assert.equal((await docsEntry(file)).enabled, false);
  const listed = await core.sources.list({ site: 'a' });
  assert.equal(listed.sources.find((s) => s.id === 'docs').enabled, false);
  const again = await core.sources.disable({ site: 'a', source: 'docs', expect: { revision: 'sha256:0' } });
  assert.deepEqual([again.unchanged, again.revision], [true, disabled.revision], 'already disabled: nothing checked');
  const enabled = await core.sources.enable({ site: 'a', source: 'docs', expect: { revision: disabled.revision } });
  assert.deepEqual([enabled.enabled, enabled.unchanged], [true, false]);
  assert.deepEqual(await docsEntry(file), docs, 'the entry is as it was before');
});

test('refusals: stale revision, unknown source, a local folder — nothing written', async () => {
  const { file, runtime } = await fileProject();
  const core = createOperatorCaller(runtime);
  const before = await readFile(file, 'utf8');
  const stale = await failureOf(core.sources.disable({ site: 'a', source: 'docs', expect: { revision: 'sha256:0' } }));
  assert.equal(stale.code, 'CONFIG_CONFLICT');
  assert.equal((await failureOf(core.sources.disable({ site: 'a', source: 'nope' }))).code, 'SOURCE_UNKNOWN');
  assert.equal((await failureOf(core.sources.disable({ site: 'a', source: 'content' }))).code, 'SOURCE_WORKING_FOLDER');
  assert.equal(await readFile(file, 'utf8'), before, 'nothing written');
});

test('a disabled source: a sync that names it is refused; its paths stay its own', async () => {
  const { runtime } = await fileProject();
  const core = createOperatorCaller(runtime);
  await core.sources.disable({ site: 'a', source: 'docs' });
  const sync = await failureOf(core.sources.sync({ site: 'a', target: { source: 'docs' } }));
  assert.deepEqual([sync.code, sync.category], ['SOURCE_DISABLED', 'refused']);
  const candidate = { id: 'more', plugin: 'git-markdown', owns: ['/docs/more'], settings: docs.settings };
  const probe = await core.sources.probe({ site: 'a', candidate });
  assert.ok(probe.fields['sources.more.owns'], JSON.stringify(probe.fields));
});

const staleOf = (disabled) => ({
  source: 'lessons',
  attempt: 7,
  status: 'failed',
  code: 'SOURCE_SYNC_FAILED',
  finished_at: '2026-11-20T10:00:00.000Z',
  selected: { snapshot: 'ss_1', sequence: 6, selected_at: '2026-11-19T10:00:00.000Z' },
  failed_items: [],
  whole: true,
  disabled,
});

test('a stale disabled source does not block a preview: its kept snapshot is used, with a warning', () => {
  const state = { bindings: [] };
  const run = (disabled) =>
    refuseStalePages({ stale: [staleOf(disabled)], requested: null, state, useSelected: [], channel: 'preview' });
  assert.throws(() => run(false), (error) => error.code === 'SOURCE_SYNC_REJECTED');
  const { warnings } = run(true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /source "lessons" is disabled: its pages come from its kept snapshot ss_1/);
});

const grant = (org, role) => ({
  principal: `account:${org}-${role}`,
  installation: false,
  memberships: [{ org, role, live: true, sites: null }],
});

test('a database site: an organisation admin disables; history names the actor; others are refused', async () => {
  const { file } = await hostedServer();
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  const owner = createOperatorCaller(runtime);
  const { revision, entry } = await owner.sites.get({ site: 'gadget' });
  const source = entry.sources[0].id;
  const as = (org, role) => createCaller(runtime, { grant: grant(org, role) });
  const input = { site: 'gadget', source, expect: { revision: String(revision) } };
  assert.equal((await failureOf(as('gadget', 'developer').sources.disable(input))).code, 'ROLE_FORBIDS');
  assert.equal((await failureOf(as('ultra', 'admin').sources.disable(input))).code, 'FORBIDDEN');
  const nobody = createCaller(runtime, { grant: null });
  assert.equal((await failureOf(nobody.sources.disable(input))).code, 'UNAUTHORIZED');
  const disabled = await as('gadget', 'admin').sources.disable(input);
  assert.equal(disabled.revision, String(revision + 1));
  const now = await owner.sites.get({ site: 'gadget' });
  assert.equal(now.entry.sources[0].enabled, false);
  const history = await owner.sites.history({ site: 'gadget' });
  assert.equal(history.revisions[0].actor, 'account:gadget-admin');
  const enabled = await as('gadget', 'admin').sources.enable({ site: 'gadget', source });
  assert.equal(enabled.revision, String(revision + 2));
  assert.equal(Object.hasOwn((await owner.sites.get({ site: 'gadget' })).entry.sources[0], 'enabled'), false);
});
