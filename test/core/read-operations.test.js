// The read operations: who may call them and what their answers may hold.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { pageFileNames } from '../../dist/core/content/page-files.js';
import { scrubberFor } from '../../dist/core/scrub.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { deleteTestBucket, localStoreConfig } from '../store/helpers.js';
import { createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT, createWorkspace } from '../integration/helpers.js';
import { BUCKET, coreErrorOf, fakeRuntime, memberOf } from './helpers.js';

const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');
const WORKSPACE = { kind: 'workspace' };

// Permissions come before the work: none of these reaches the runtime's site settings.
const OPERATIONS_ON_A_SITE = {
  'sources.list': (core) => core.sources.list({ site: 'acme' }),
  'content.validate': (core) => core.content.validate({ site: 'acme', input: WORKSPACE }),
  'content.changes': (core) => core.content.changes({ site: 'acme', input: WORKSPACE }),
  'branches.list': (core) => core.branches.list({ site: 'acme' }),
  'branches.history': (core) => core.branches.history({ site: 'acme', branch: 'main' }),
};

for (const [name, call] of Object.entries(OPERATIONS_ON_A_SITE)) {
  test(`${name}: a grant of another organisation gets FORBIDDEN, no grant UNAUTHORIZED`, async () => {
    const { runtime } = fakeRuntime({ org: 'acme-org' });
    const forbidden = await coreErrorOf(call(createCaller(runtime, { grant: memberOf('other-org') })));
    assert.equal(forbidden.coreError.code, 'FORBIDDEN');
    assert.equal(forbidden.code, 'FORBIDDEN');
    const unauthorized = await coreErrorOf(call(createCaller(runtime, { grant: null })));
    assert.equal(unauthorized.coreError.code, 'UNAUTHORIZED');
  });
}

test('sites.list and sources.plugins: no grant gets UNAUTHORIZED', async () => {
  const { runtime } = fakeRuntime({ org: 'acme-org' });
  const core = createCaller(runtime, { grant: null });
  assert.equal((await coreErrorOf(core.sites.list())).coreError.code, 'UNAUTHORIZED');
  assert.equal((await coreErrorOf(core.sources.plugins())).coreError.code, 'UNAUTHORIZED');
});

test('sites.list names no site: a grant of another organisation sees none of them, and is not refused', async () => {
  const { runtime } = fakeRuntime({ org: 'acme-org' });
  assert.deepEqual(await createCaller(runtime, { grant: memberOf('other-org') }).sites.list(), { sites: [] });
});

test('sources.plugins belongs to no organisation: any grant may read it, without where the registry lies', async () => {
  const { runtime } = fakeRuntime({ org: 'acme-org' });
  const answer = await createCaller(runtime, { grant: memberOf('other-org') }).sources.plugins();
  assert.ok(answer.plugins.some((plugin) => plugin.id === 'local-markdown'));
  assert.equal(typeof answer.registryFile, 'boolean');
  assert.equal(answer.registry, undefined);
});

describe('a plugin that fails with a secret in its message', () => {
  let dir;
  let env;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-leaky-'));
    const pkg = path.join(dir, 'node_modules', 'leaky');
    await mkdir(pkg, { recursive: true });
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: 'leaky', version: '1.0.0', type: 'module', main: 'index.js' }));
    await writeFile(path.join(pkg, 'index.js'), "throw new Error('GET https://api.example.com/x?token=s3cr3t-token failed');\n");
    const file = path.join(dir, 'foliwake.plugins.json');
    await writeFile(file, JSON.stringify({ version: 1, plugins: [{ package: 'leaky' }] }));
    env = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_PLUGINS: file };
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const plugins = (...args) => promisify(execFile)(process.execPath, [CLI, 'source', 'plugins', ...args], { cwd: dir, env }).catch((error) => error);

  test('the answer holds a fixed text, also for an operator without --debug', async () => {
    const result = await plugins('--json');
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /s3cr3t-token/);
    const answer = JSON.parse(result.stdout);
    assert.deepEqual(answer.problems.map((p) => [p.pluginId ?? p.package, p.code, p.message]), [['leaky', 'SOURCE_PLUGIN_UNAVAILABLE', 'This plugin cannot be loaded.']]);
    assert.equal(answer.unavailable[0].reason, 'This plugin cannot be loaded.');
  });

  test('--debug gives the original on stderr, never in the answer', async () => {
    const result = await plugins('--json', '--debug');
    assert.match(result.stderr, /s3cr3t-token/);
    assert.doesNotMatch(result.stdout, /s3cr3t-token/);
  });
});

test('free text of a diagnostic: arbitrary roots, UNC, colon-prefixed paths and every folder of the site go', () => {
  const scrub = scrubberFor({ codeRoot: '/work/my code', stateDir: '/state dir', roots: ['/work/my code/sources/a b', '/content here'], words: [BUCKET] });
  for (const [text, gone] of [
    ['see /checkout-private/secret/file.md', 'checkout-private'],
    ['see \\\\fileserver\\share\\x.md', 'fileserver'],
    ['from local:/srv/old-checkout today', 'old-checkout'],
    ['in /content here/page.md', 'content here'],
    ['in /work/my code/sources/a b/page.md', 'a b'],
    [`bucket ${BUCKET}`, BUCKET],
    ['a link to /private-page', 'private-page'],
  ]) {
    const out = scrub(text);
    assert.ok(!out.includes(gone), out);
  }
  assert.equal(scrub('content/index.md: 2 errors'), 'content/index.md: 2 errors', 'a relative file stays');
});

test('the CLI runtime gives core the --content folder and the source roots as private', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-roots-'));
  try {
    const { file } = await writeSiteConfig(dir, { sources: [{ id: 'docs', plugin: 'local-markdown', owns: ['/'], settings: { root: '/elsewhere/docs root' } }] });
    const [site] = await createCliRuntime({ configFile: file, contentFolder: '/my content', debug: false }).sites();
    assert.ok(site.privateValues.roots.includes('/my content'));
    assert.ok(site.privateValues.roots.includes('/elsewhere/docs root'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('page files never climb out of the code', { skip: SKIP_STORE }, () => {
  const BAD_FIELD = '```component\nname: hero\nnope: 1\n```\n';
  const page = (id, urlPath, body = '') => `---\nid: ${id}\npath: ${urlPath}\ntitle: T\n---\n\n# T\n\n${body}`;
  let root;
  let frontend;
  let bucket;
  let file;

  const run = async (...args) => {
    const result = await promisify(execFile)(process.execPath, [CLI, ...args, '--config', file, '--json'], { cwd: os.tmpdir(), env: { ...process.env, NODE_NO_WARNINGS: '1' } }).catch((error) => error);
    return { code: result.code ?? 0, answer: JSON.parse(result.stdout), text: result.stdout };
  };
  const assertNothingAround = (text) => {
    assert.doesNotMatch(text, /\.\.[\\/]/, text);
    assert.doesNotMatch(text, /secret-dir|other-folder/, text);
  };

  before(async () => {
    // The quickstart's layout: code and content side by side, next to the configuration.
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-layout-')));
    frontend = path.join(root, 'frontend');
    await mkdir(path.join(root, 'content'), { recursive: true });
    await mkdir(frontend);
    for (const dir of ['components', 'scripts', 'styles']) await cp(path.join(PROJECT_ROOT, dir), path.join(frontend, dir), { recursive: true });
    await writeFile(path.join(root, 'content/notes.md'), page('notes', '/notes', BAD_FIELD));
    await writeFile(path.join(root, 'content/fine.md'), page('fine', '/fine'));
    bucket = `foliwake-test-layout-${randomBytes(4).toString('hex')}`;
    ({ file } = await writeSiteConfig(root, { bucket, code: { root: './frontend', repository: null } }));
    await ensureBucket(createS3Store({ ...localStoreConfig(), bucket }));
  });
  after(async () => {
    await deleteTestBucket({ ...localStoreConfig(), bucket }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  test('content.validate, quickstart layout: `notes.md`, not `../content/notes.md`', async () => {
    const { code, answer, text } = await run('page', 'check');
    assert.equal(code, 1);
    assert.ok(answer.diagnostics.some((d) => d.file === 'notes.md' && d.severity === 'error'), text);
    assertNothingAround(text);
  });

  test('content.changes, quickstart layout', async () => {
    const { code, answer, text } = await run('page', 'changes');
    assert.equal(code, 0, text);
    assert.deepEqual(answer.pages.map((row) => row.file).sort(), ['fine.md', 'notes.md']);
    assertNothingAround(text);
  });

  test('external --content, both operations; a duplicate names the other file by the same rule', async () => {
    const outside = path.join(root, 'secret-dir', 'other-folder');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'one.md'), page('same', '/one'));
    await writeFile(path.join(outside, 'two.md'), page('same', '/two', '![x](../../../outside-the-content.jpg)\n'));
    const check = await run('page', 'check', '--content', outside);
    assert.equal(check.code, 1);
    const files = check.answer.diagnostics.map((d) => d.file);
    assert.ok(files.includes('one.md') && files.includes('two.md'), check.text);
    assert.ok(check.answer.diagnostics.some((d) => /one\.md|two\.md/.test(d.message)), 'the other file is still named');
    assertNothingAround(check.text);
    const changes = await run('page', 'changes', '--content', outside);
    assert.equal(changes.code, 0, changes.text);
    assert.deepEqual(changes.answer.pages.map((row) => row.file).sort(), ['one.md', 'two.md']);
    assertNothingAround(changes.text);
  });
});

test('a file inside the code keeps its path; any other climbing path in a diagnostic is hidden', () => {
  const names = pageFileNames({ cwd: '/w/code', contentRoot: '/w/content', scrub: (text) => text });
  assert.equal(names.file('content/a.md'), 'content/a.md');
  assert.equal(names.file('../content/sub/a.md'), 'sub/a.md');
  assert.equal(names.file('../content'), '.');
  assert.equal(names.file('../../secret-dir/x.md'), '<path>');
  assert.equal(names.file('../contents-nearby/x.md'), '<path>');
  assert.equal(names.text('see ../../secret-dir/x.md and ../content/a.md, or a/../../secret-dir/y.md'), 'see <path> and a.md, or <path>');
  assert.equal(names.text('see ..\\..\\secret-dir\\x.md'), 'see <path>');
  assert.equal(names.text('a relative page.md stays; so does ... and v1.2'), 'a relative page.md stays; so does ... and v1.2');
});

test('a resource alone lists its commands', () => {
  const help = (topic) => spawnSync(process.execPath, [CLI, topic], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } }).stdout;
  for (const words of ['page changes', 'page check', 'page unpublish']) assert.match(help('page'), new RegExp(words));
  for (const words of ['branch bootstrap', 'branch delete', 'branch history', 'branch list', 'branch update']) assert.match(help('branch'), new RegExp(words));
  for (const words of ['code prepare', 'code release', 'code rollback']) assert.match(help('code'), new RegExp(words));
});

test('input is strict: an unknown key and any input but the workspace are refused', async () => {
  const core = createOperatorCaller(fakeRuntime().runtime);
  for (const call of [core.sources.list({ site: 'acme', extra: 1 }), core.branches.history({ site: 'acme' }), core.content.validate({ site: 'acme', input: { kind: 'artifact', ref: 'x' } }), core.content.validate({ site: 'acme' })]) {
    assert.equal((await coreErrorOf(call)).coreError.code, 'INVALID_INPUT');
  }
});

describe('through the CLI, against real settings and no store', () => {
  let dir;
  let workspace;
  let file;
  const env = { ...process.env, NODE_NO_WARNINGS: '1' };
  const cli = async (...args) => {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args, '--config', file], { cwd: os.tmpdir(), env });
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  };

  before(async () => {
    workspace = await createWorkspace();
    dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-read-'));
    ({ file } = await writeSiteConfig(workspace.cwd, { bucket: BUCKET, endpoint: 'http://127.0.0.1:1', code: { root: '.', repository: 'https://user:hunter2@example.com/acme.git' } }));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
    await workspace.remove();
  });

  const assertPrivate = (text) => {
    assert.doesNotMatch(text, new RegExp(`${BUCKET}|hunter2|127\\.0\\.0\\.1:1\\b`), text);
    assert.ok(!text.includes(workspace.cwd), text);
    assert.doesNotMatch(text, /\/(?:private|var|tmp|Users|home)\//, text);
  };

  test('site list: where the site answers, not its bucket, state or folders', async () => {
    const result = await cli('site', 'list', '--json');
    assert.equal(result.code, 0, result.stderr);
    const [site] = JSON.parse(result.stdout).sites;
    assert.equal(site.id, 'local');
    assert.equal(site.org, 'default');
    assert.match(site.binding, /^unreadable: STORE_/);
    for (const key of ['storage', 'codeRoot', 'contentRoot', 'stateDir']) assert.equal(site[key], undefined, key);
    assertPrivate(result.stdout);
    const text = await cli('site', 'list');
    assert.match(text.stdout, /^local$/m);
    assertPrivate(text.stdout);
  });

  test('source list: the projection, private values out', async () => {
    const result = await cli('source', 'list', '--json');
    assert.equal(result.code, 0, result.stderr);
    const answer = JSON.parse(result.stdout);
    assert.deepEqual(answer.sources.map((source) => [source.id, source.mode]), [['content', 'working-folder']]);
    assertPrivate(result.stdout);
  });

  test('page check: a diagnostic keeps its relative file, not a path in its text; errors exit 1; --json is the answer', async () => {
    const clean = await cli('page', 'check', '--json');
    assert.equal(clean.code, 0, clean.stderr);
    assert.deepEqual([JSON.parse(clean.stdout).pages, JSON.parse(clean.stdout).errors], [3, 0]);
    await writeFile(workspace.file('content/broken.md'), `---\nid: broken\npath: /broken\ntitle: Broken\n---\n\n# Broken\n\nSee ${workspace.cwd}/secret and [a link](/no-such-page).\n\n\`\`\`component\nname: nope\n\`\`\`\n`);
    try {
      const result = await cli('page', 'check', '--json');
      assert.equal(result.code, 1);
      const answer = JSON.parse(result.stdout);
      assert.ok(answer.errors > 0);
      const broken = answer.diagnostics.filter((d) => d.file === 'content/broken.md');
      assert.ok(broken.length > 0, result.stdout);
      assert.ok(broken.some((d) => d.code === 'CONTENT_LINK_UNKNOWN_PATH'), 'the file says which page; a path in the message reads <path>');
      assertPrivate(result.stdout);
      const text = await cli('page', 'check');
      assert.equal(text.code, 1);
      assert.match(text.stdout, /^content\/broken\.md:\d+:\d+ (error|warning) /m);
    } finally {
      await rm(workspace.file('content/broken.md'));
    }
  });

  test('page check: `--content` is refused where the sources need the ledger, with a fixed text', async () => {
    const other = await mkdtemp(path.join(dir, 'ledger-'));
    const { file: ledgerFile } = await writeSiteConfig(other, { bucket: BUCKET, endpoint: 'http://127.0.0.1:1', code: { root: workspace.cwd, repository: null }, contentRoot: undefined, sources: [
      { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: workspace.file('content') } },
      { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: workspace.file('content') } },
    ] });
    const result = await promisify(execFile)(process.execPath, [CLI, 'page', 'check', '--config', ledgerFile, '--content', workspace.file('content'), '--json'], { cwd: os.tmpdir(), env }).catch((error) => error);
    assert.equal(result.code, 1);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'SOURCE_CONTENT_OVERRIDE_REFUSED');
    assert.equal(error.category, 'refused');
    assertPrivate(JSON.stringify(error));
  });

  test('branch list and page changes: a store that cannot be reached is a core failure without the address', async () => {
    for (const args of [['branch', 'list'], ['branch', 'history', 'main'], ['page', 'changes']]) {
      const result = await cli(...args, '--json');
      assert.equal(result.code, 1, args.join(' '));
      assert.equal(JSON.parse(result.stdout).error.category, 'unavailable', args.join(' '));
      assertPrivate(result.stdout);
    }
  });

  test('the old names are gone, without aliases', async () => {
    for (const args of [['check'], ['drafts'], ['sources'], ['plugins'], ['branch', 'show', 'main']]) {
      const result = await cli(...args);
      assert.equal(result.code, 2, args.join(' '));
    }
  });
});
