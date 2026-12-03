// core sources.add: a new source written into a site kept in a project file and into one kept in
// the site database; the same entry again is `unchanged`; another entry under that id, a stale
// revision, an owned path of another source, `operator` and broken rules are refused by field.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';
import { removeDir, tempDir } from './helpers.js';

const dirs = [];
after(async () => {
  closeSiteStores();
  await Promise.all(dirs.map(removeDir));
});

/** A local project whose file lists one site with one working folder. */
async function fileProject() {
  const dir = await tempDir('source-add');
  dirs.push(dir);
  await mkdir(path.join(dir, 'content'), { recursive: true });
  await mkdir(path.join(dir, 'ge'), { recursive: true });
  const site = {
    id: 'a',
    code: { root: '.', repository: null },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['=/', '/help'], settings: { root: './content' } }],
    storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
    stateDir: './state',
    liveHosts: ['a.localhost'],
    previewBaseHost: 'preview.a.localhost',
  };
  const file = path.join(dir, 'foliwake.config.json');
  await writeFile(file, `${JSON.stringify({ version: 1, sites: [site] }, null, 2)}\n`);
  return { file, runtime: createCliRuntime({ configFile: file, contentFolder: null, debug: false }) };
}

const lessons = (extra = {}) => ({
  id: 'ge',
  plugin: 'local-markdown',
  owns: ['/lessons/ge'],
  settings: { root: './ge' },
  ...extra,
});

async function revisionOf(core, site) {
  return (await core.sources.probe({ site, source: 'content' })).revision;
}

const failureOf = (promise) =>
  promise.then(
    () => assert.fail('expected a refusal'),
    (error) => error.coreError,
  );

test('a file site: added at the revision; again: unchanged; another entry: SOURCE_EXISTS', async () => {
  const { file, runtime } = await fileProject();
  const core = createOperatorCaller(runtime);
  const revision = await revisionOf(core, 'a');
  assert.match(revision, /^sha256:/);
  const rules = [{ match: '{page}.md', path: '/lessons/ge/{page}' }];
  const added = await core.sources.add({ site: 'a', entry: lessons({ mappings: rules }), expect: { revision } });
  assert.equal(added.unchanged, false);
  assert.notEqual(added.revision, revision);
  assert.deepEqual(added.source, { id: 'ge', plugin: 'local-markdown', owns: ['/lessons/ge'], mappings: 1 });
  assert.match(added.nextSteps.at(-1), /foliwake source sync --site a --source ge/);
  const written = JSON.parse(await readFile(file, 'utf8')).sites[0].sources;
  assert.deepEqual(
    written.map((s) => s.id),
    ['content', 'ge'],
  );
  assert.deepEqual(written[1].mappings, rules);
  const again = await core.sources.add({ site: 'a', entry: lessons({ mappings: rules }), expect: { revision } });
  assert.deepEqual(
    [again.unchanged, again.revision],
    [true, added.revision],
    'a retry with the old revision is unchanged',
  );
  const other = await failureOf(
    core.sources.add({ site: 'a', entry: lessons({ owns: ['/ge'] }), expect: { revision: added.revision } }),
  );
  assert.equal(other.code, 'SOURCE_EXISTS');
});

test('refusals: stale revision, overlapping path, operator, broken rules — by field, nothing written', async () => {
  const { file, runtime } = await fileProject();
  const core = createOperatorCaller(runtime);
  const revision = await revisionOf(core, 'a');
  const before = await readFile(file, 'utf8');
  const add = (entry, expect = { revision }) => failureOf(core.sources.add({ site: 'a', entry, expect }));
  assert.equal((await add(lessons(), { revision: 'sha256:0' })).code, 'CONFIG_CONFLICT');
  const overlap = await add(lessons({ owns: ['/help/ge'] }));
  assert.equal(overlap.code, 'SOURCE_CONFIG_INVALID');
  assert.ok(
    overlap.fields.some((f) => f.path === 'sources.ge.owns'),
    JSON.stringify(overlap.fields),
  );
  const orgAdmin = createCaller(runtime, {
    grant: {
      principal: 'account:acc_x',
      installation: false,
      memberships: [{ org: 'default', role: 'admin', live: false, sites: null }],
    },
  });
  const withOperator = lessons({ operator: { allowPrivateHosts: ['cms.internal'] } });
  const operator = await failureOf(orgAdmin.sources.add({ site: 'a', entry: withOperator, expect: { revision } }));
  assert.equal(operator.category, 'refused');
  assert.deepEqual(
    operator.fields.map((f) => f.path),
    ['sources.ge.operator'],
  );
  const rules = await add(lessons({ mappings: [{ match: '{', path: '/x' }] }));
  assert.ok(
    rules.fields.some((f) => f.path === 'sources.ge.mappings'),
    JSON.stringify(rules.fields),
  );
  assert.equal(await readFile(file, 'utf8'), before, 'nothing written');
});

test("the installation names a new source's operator settings (a private host); the probe accepts them", async () => {
  const { file, runtime } = await fileProject();
  const core = createOperatorCaller(runtime);
  const revision = await revisionOf(core, 'a');
  const entry = lessons({ operator: { allowPrivateHosts: ['cms.internal'] } });
  const probe = await core.sources.probe({ site: 'a', candidate: entry });
  assert.deepEqual(probe.fields, {}, 'no OPERATOR_ONLY for the installation');
  const added = await core.sources.add({ site: 'a', entry, expect: { revision } });
  assert.equal(added.unchanged, false);
  const written = JSON.parse(await readFile(file, 'utf8')).sites[0].sources[1];
  assert.deepEqual(written.operator, { allowPrivateHosts: ['cms.internal'] });
});

test('a database site: the installation adds at the revision; an author may not; history names the actor', async () => {
  const { file } = await hostedServer();
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  const core = createOperatorCaller(runtime);
  const before = await core.sites.get({ site: 'gadget' });
  const lessons = { ...before.entry.sources[0], owns: ['/lessons'] };
  const narrowed = { ...before.entry, sources: [lessons] };
  await core.sites.update({ site: 'gadget', expect: { revision: before.revision }, entry: narrowed });
  const { revision, entry } = await core.sites.get({ site: 'gadget' });
  const candidate = {
    id: 'extra',
    plugin: 'git-markdown',
    owns: ['/extra'],
    settings: { repository: 'https://github.com/acme/extra', branch: 'main' },
  };
  const author = createCaller(runtime, {
    grant: {
      principal: 'account:x',
      installation: false,
      memberships: [{ org: 'gadget', role: 'author', live: false, sites: null }],
    },
  });
  assert.equal(
    (await failureOf(author.sources.add({ site: 'gadget', entry: candidate, expect: { revision: String(revision) } })))
      .code,
    'ROLE_FORBIDS',
  );
  const added = await core.sources.add({ site: 'gadget', entry: candidate, expect: { revision: String(revision) } });
  assert.equal(added.revision, String(revision + 1));
  const now = await core.sites.get({ site: 'gadget' });
  assert.deepEqual(
    now.entry.sources.map((s) => s.id),
    [...entry.sources.map((s) => s.id), 'extra'],
  );
  const history = await core.sites.history({ site: 'gadget' });
  assert.equal(history.revisions[0].actor, 'operator:cli');
});

test('a database site, its organisation admin: credential names in the site namespace only', async () => {
  const { file } = await hostedServer();
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  const owner = createOperatorCaller(runtime);
  const before = await owner.sites.get({ site: 'gadget' });
  const lessons = { ...before.entry.sources[0], owns: ['/lessons'] };
  await owner.sites.update({
    site: 'gadget',
    expect: { revision: before.revision },
    entry: { ...before.entry, sources: [lessons] },
  });
  const admin = createCaller(runtime, {
    grant: {
      principal: 'account:gadget-admin',
      installation: false,
      memberships: [{ org: 'gadget', role: 'admin', live: true, sites: null }],
    },
  });
  const settings = { repository: 'https://github.com/acme/docs', branch: 'main' };
  const docs = (name) => ({
    id: 'docs',
    plugin: 'git-markdown',
    owns: ['/docs'],
    settings,
    credentials: { token: name },
  });
  const revision = String(before.revision + 1);
  const shared = await failureOf(
    admin.sources.add({ site: 'gadget', entry: docs('FOLIWAKE_GOOGLE_SA_KEY'), expect: { revision } }),
  );
  assert.equal(shared.code, 'FIELD_SERVER_OWNED', "an installation-wide name is the installation's to assign");
  const own = await admin.sources.add({ site: 'gadget', entry: docs('GADGET__DOCS_TOKEN'), expect: { revision } });
  assert.equal(own.unchanged, false);
});
