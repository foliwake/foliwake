// `foliwake plugins`, `sources` and `sync` through the real launcher
// (subprocesses), with the fixture plugins registered by FOLIWAKE_PLUGINS.
// The bucket is never created: these commands only read it (an absent bucket
// means no published pages); none of them writes to the store.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

import { REPO, installPlugins, makeFolder, removeDir, tempDir, writeFixturePages } from './helpers.js';

const CLI = path.join(REPO, 'src/cli/foliwake.js');
const SECRET = 'cli-secret-token-42';
let dir;
let env;

async function cli(args) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args, ...(args[1] === 'plugins' ? [] : ['--config', path.join(dir, 'foliwake.config.json')])], { cwd: dir, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

before(async () => {
  dir = await tempDir('sources-cli');
  const pluginsFile = await installPlugins(dir);
  env = { ...process.env, FOLIWAKE_PLUGINS: pluginsFile, DOCS_TOKEN: SECRET, NODE_NO_WARNINGS: '1' };
  for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(dir, 'code', sub), { recursive: true });
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home', body: 'See [the docs](/docs/a).', image: './images/road.jpg' }]);
  await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Back [home](/).', image: { name: 'road.jpg', file: 'road.jpg', alt: 'Road' } }] });
  await writeFile(path.join(dir, 'foliwake.config.json'), JSON.stringify({
    version: 1,
    sites: [{
      id: 'a',
      code: { root: './code', repository: null },
      sources: [
        { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
        { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' }, displayName: 'Docs' },
      ],
      storage: { endpoint: 'http://127.0.0.1:8333', bucket: `foliwake-test-never-${process.pid}` },
      stateDir: './state',
      liveHosts: ['a.localhost'],
      previewBaseHost: 'preview.a.localhost',
    }],
  }, null, 2));
});
after(() => removeDir(dir));

describe('content-source CLI', () => {
  test('plugins: registered packages with versions and API compatibility, plus the planned catalog', async () => {
    const result = await cli(['source', 'plugins', '--json']);
    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.apiVersion, 1);
    assert.deepEqual(json.plugins.map((p) => [p.id, p.package, p.packageVersion, p.compatible]), [['local-markdown', null, '0.0.0', true], ['fixture-pages', '@fixture/foliwake-fixture-pages', '1.2.3', true], ['fixture-failing', 'foliwake-fixture-failing', '0.1.0', true]]);
    assert.equal(json.planned.length, 10);
    assert.ok(json.planned.every((p) => p.status === 'planned'));
    // The explicit file selects no shipped connector: they are disabled by configuration, not planned.
    assert.deepEqual(json.disabled.map((p) => [p.id, p.status, p.origin]), [['drupal', 'disabled', 'shipped'], ['git-markdown', 'disabled', 'shipped'], ['google-docs', 'disabled', 'shipped'], ['google-drive-markdown', 'disabled', 'shipped']]);
    assert.ok(json.unavailable.every((p) => p.status === 'unavailable'));
    const human = await cli(['source', 'plugins']);
    assert.match(human.stdout, /fixture-pages\s+Fixture pages · @fixture\/foliwake-fixture-pages@1\.2\.3 · API 1/);
  });

  test('before sync: sources lists both; check fails with SOURCE_NOT_SYNCED for the remote source', async () => {
    const sources = JSON.parse((await cli(['source', 'list', '--json'])).stdout);
    assert.deepEqual(sources.sources.map((s) => [s.id, s.plugin, s.status, s.owns, s.mode, s.selected]), [['content', 'local-markdown', 'installed', ['=/'], 'working-folder', null], ['docs', 'fixture-pages', 'installed', ['/docs'], 'snapshot', null]]);
    assert.equal(sources.sources[1].displayName, 'Docs');
    const check = await cli(['page', 'check']);
    assert.equal(check.code, 1);
    assert.match(check.stderr.replace(/\s*›\s*|\s+/g, ' '), /SOURCE_NOT_SYNCED: A content source of this site has no selected snapshot; sync it first\./);
  });

  // `sync` reads the configured store (published pages); without the store it cannot run.
  test('sync: one result per source, unknown source exits 1, credentials never printed; then check reads the combined root', { skip: process.env.FOLIWAKE_SKIP_STORE === '1' ? 'FOLIWAKE_SKIP_STORE=1: sync reads the store (published pages); not a transport case' : false }, async () => {
    const unknown = await cli(['source', 'sync', '--source', 'nope']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /SOURCE_UNKNOWN: This site has no such content source\./);
    const synced = await cli(['source', 'sync', '--json']);
    assert.equal(synced.code, 0, synced.stdout + synced.stderr);
    const json = JSON.parse(synced.stdout).result;
    assert.deepEqual(json.results.map((r) => [r.source, r.status]), [['content', 'selected'], ['docs', 'selected']]);
    assert.equal(json.results[1].items.length, 1);
    assert.match(json.results[1].items[0].page_id, /^doc-a-[0-9a-f]{12}$/);
    assert.equal(json.results[0].mode, 'working-folder');
    assert.equal(json.results[1].accepted, true);
    const one = await cli(['source', 'sync', '--source', 'docs']);
    assert.equal(one.code, 0);
    assert.match(one.stdout, /Source docs: no changes \(1 page\(s\)\)/);
    assert.match(one.stdout, /Sync changes neither preview nor live\./);
    for (const output of [synced.stdout, synced.stderr, one.stdout, one.stderr]) assert.ok(!output.includes(SECRET));
    const listed = JSON.parse((await cli(['source', 'list', '--json'])).stdout);
    assert.ok(listed.sources.every((s) => s.selected && s.selected.current === true));
    // The home page links to the docs page by path; ids are taken from the persisted bindings.
    await writeFile(path.join(dir, 'up', 'pages.json'), JSON.stringify({ revision: 'r2', token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Back [home](/).', image: { name: 'missing.jpg', file: 'missing.jpg', alt: 'Gone' } }] }));
    const rejected = await cli(['source', 'sync', '--source', 'docs']);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stdout, /Source docs: new changes not accepted · the previously accepted content stays · preview and published pages unchanged · \d+ problems?/);
    assert.match(rejected.stdout, /\[SOURCE_ITEM_MISSING\]/, 'each problem ends with its code');
    assert.doesNotMatch(rejected.stdout, /ss_[0-9a-f]{32}/);
    assert.match(rejected.stdout, /Technical details \(snapshot, attempt, engine text\): --verbose\./);
    // --verbose: the snapshot that stays selected, the attempt and the engine's own text, for support.
    const verbose = await cli(['source', 'sync', '--source', 'docs', '--verbose']);
    assert.equal(verbose.code, 1);
    assert.match(verbose.stdout, /status rejected \(SOURCE_ITEM_MISSING\)/);
    assert.match(verbose.stdout, /selected snapshot ss_[0-9a-f]{32} \(since \S+\)/);
    assert.match(verbose.stdout, /\[SOURCE_ITEM_MISSING\]/);
    const listedAfter = JSON.parse((await cli(['source', 'list', '--json'])).stdout);
    const docs = listedAfter.sources.find((s) => s.id === 'docs');
    assert.equal(docs.stale, true);
    assert.equal(docs.latestAttempt.status, 'rejected');
    const check = await cli(['page', 'check']);
    assert.equal(check.code, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /2 page\(s\) checked: 0 error\(s\)/);
  });
});
