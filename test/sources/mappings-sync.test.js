// Source path mappings in a sync and in the content root (content-source-plugins.md "Path mappings"):
// the engine applies the rules to the documents a plugin reports (plugins unchanged), records them in
// the snapshot, and compiles a snapshot with the rules it was made with.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { readManifest, readSelection, resolveContentRoot } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, installPlugins, makeSite, registryOf, removeDir, tempDir, writeFixturePages } from './helpers.js';

const RULES = [
  { match: 'README.md', ignore: true },
  { match: '{*}[{topic}]/{lang}.md', path: '/lessons/ge/{topic}/{lang}', metadata: { country: 'ge', topic: '{topic}', lang: '{lang}' } },
];

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('mappings-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));

async function lessonFolder() {
  const dir = await tempDir('mappings');
  dirs.push(dir);
  const write = async (file, lines) => {
    const absolute = path.join(dir, 'ge', ...file.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, ['---', ...lines, '---', '', '# Lesson', ''].join('\n'));
  };
  await write('1. Сигналы [signals]/ru.md', ['id: signals-ru', 'title: Сигналы']);
  await write('1. Сигналы [signals]/ka.md', ['id: signals-ka', 'title: სიგნალები']);
  await write('README.md', ['id: readme', 'title: Notes for authors']);
  return { dir, write };
}

const geSource = (rules = RULES) => ({ id: 'ge', plugin: 'local-markdown', owns: ['/lessons/ge'], settings: { root: './ge' }, mappings: rules });

describe('a source with path mappings', () => {
  test('sync: paths from the rules, the README ignored, the rules recorded in the snapshot', async () => {
    const { dir } = await lessonFolder();
    const site = makeSite({ dir, sources: [geSource()], registry });
    const result = await syncSource(site, 'ge', { registry, publishedPages: NO_PUBLISHED });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    assert.deepEqual(result.items.map((i) => [i.document, i.path]).sort(), [
      ['1. Сигналы [signals]/ka.md', '/lessons/ge/signals/ka'],
      ['1. Сигналы [signals]/ru.md', '/lessons/ge/signals/ru'],
    ]);
    const manifest = await readManifest(site, 'ge', result.snapshot);
    assert.deepEqual(manifest.mappings, RULES);
    assert.equal(manifest.config_digest, site.sources[0].configDigest);
    // The working folder's content root compiles with the configured rules.
    const content = await resolveContentRoot(site, { registry, persistIdentity: false });
    const built = await buildSite({ cwd: content.root, contentRoot: content.root, renderPages: () => false, mapper: content.mapper });
    assert.deepEqual(built.pages.map((p) => [p.source, p.path, p.fields]), [
      ['1. Сигналы [signals]/ka.md', '/lessons/ge/signals/ka', { country: 'ge', topic: 'signals' }],
      ['1. Сигналы [signals]/ru.md', '/lessons/ge/signals/ru', { country: 'ge', topic: 'signals' }],
    ]);
    await content.dispose();

    // A rule change that changes only a value (same Markdown bytes) changes the page's input digest.
    const changed = makeSite({ dir, sources: [geSource([RULES[0], { ...RULES[1], metadata: { ...RULES[1].metadata, country: 'am' } }])], registry });
    const resynced = await syncSource(changed, 'ge', { registry, publishedPages: NO_PUBLISHED });
    assert.equal(resynced.status, 'selected', JSON.stringify(resynced.diagnostics));
    const digests = (items) => Object.fromEntries(items.map((i) => [i.document, i.digest]));
    for (const [document, digest] of Object.entries(digests(resynced.items))) assert.notEqual(digest, digests(result.items)[document], document);
  });

  test('an unmapped or invalid document rejects the sync; the selection stays', async () => {
    const { dir, write } = await lessonFolder();
    const site = makeSite({ dir, sources: [geSource()], registry });
    const good = await syncSource(site, 'ge', { registry, publishedPages: NO_PUBLISHED });
    assert.equal(good.status, 'selected');
    await write('notes.md', ['id: notes', 'title: Notes']);
    const unmapped = await syncSource(site, 'ge', { registry, publishedPages: NO_PUBLISHED });
    assert.equal(unmapped.status, 'rejected');
    assert.equal(unmapped.code, 'SOURCE_PATH_UNMAPPED');
    assert.match(unmapped.diagnostics.find((d) => d.code === 'SOURCE_PATH_UNMAPPED').message, /"notes\.md" fits no path mapping rule of source "ge"/);
    await rm(path.join(dir, 'ge', 'notes.md'));
    await write('2. Знаки [Signs]/ru.md', ['id: signs-ru', 'title: Знаки']);
    const invalid = await syncSource(site, 'ge', { registry, publishedPages: NO_PUBLISHED });
    assert.equal(invalid.code, 'SOURCE_MAPPING_VALUE_INVALID');
    assert.equal((await readSelection(site, 'ge')).snapshot, good.snapshot);
  });

  test('a snapshot compiles with the rules it was made with, not the configuration\'s', async () => {
    const dir = await tempDir('mappings-snapshot');
    dirs.push(dir);
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: 't', items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: 'A.' }] });
    const entry = { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } };
    const rules = [{ match: '{name}.md', path: '/docs/m-{name}', metadata: { kind: 'doc-{name}' } }];
    const site = makeSite({ dir, sources: [{ ...entry, mappings: rules }], registry });
    const result = await syncSource(site, 'docs', { registry, publishedPages: NO_PUBLISHED, env: { DOCS_TOKEN: 't' } });
    assert.equal(result.status, 'selected', JSON.stringify(result.diagnostics));
    // The plugin writes `path:`: the front matter wins, with a warning.
    assert.deepEqual(result.items.map((i) => i.path), ['/docs/a']);
    assert.ok(result.diagnostics.some((d) => d.code === 'CONTENT_PATH_OVERRIDES_MAPPING' && d.severity === 'warning'));
    // The configuration drops its rules; the selected snapshot still compiles with its own.
    const unmapped = makeSite({ dir, sources: [entry], registry });
    const content = await resolveContentRoot(unmapped, { registry, persistIdentity: false });
    assert.equal(content.layout, 'combined', 'the fixture plugin does not preserve layout: the snapshot is copied under docs/');
    const built = await buildSite({ cwd: content.root, contentRoot: content.root, renderPages: () => false, mapper: content.mapper });
    assert.deepEqual(built.pages.map((p) => [p.source, p.fields]), [['docs/a.md', { kind: 'doc-a' }]]);
    await content.dispose();
  });
});

describe('sources.mappingsCheck (`foliwake source mappings check`)', () => {
  test('before → after per document, unmatched files and problems; rules from a file instead of the configured ones', async () => {
    const { makeProject } = await import('../publish/sites-helpers.js');
    const { createCliRuntime } = await import('../../dist/cli/core-runtime.js');
    const { closeCore, createOperatorCaller } = await import('../../dist/core/index.js');
    const project = await makeProject({ ids: ['a'] });
    dirs.push(project.root);
    const { dir } = await lessonFolder();
    const config = JSON.parse(await (await import('node:fs/promises')).readFile(project.file, 'utf8'));
    const [site] = config.sites;
    config.sites = [{ ...site, sources: [{ ...geSource(), settings: { root: path.join(dir, 'ge') } }] }];
    await writeFile(project.file, JSON.stringify(config, null, 2));
    const runtime = createCliRuntime({ configFile: project.file, contentFolder: null, debug: false });
    try {
      const core = createOperatorCaller(runtime);
      const configured = await core.sources.mappingsCheck({ site: 'a' });
      const [ge] = configured.sources;
      assert.equal(ge.mode, 'working-folder');
      assert.deepEqual(ge.documents.map((d) => [d.document, d.before, d.after, d.outcome]), [
        ['1. Сигналы [signals]/ka.md', '/lessons/ge/signals/ka', '/lessons/ge/signals/ka', 'page'],
        ['1. Сигналы [signals]/ru.md', '/lessons/ge/signals/ru', '/lessons/ge/signals/ru', 'page'],
        ['README.md', null, null, 'ignored'],
      ]);
      assert.equal(ge.errors, 0);
      // Other rules: the README is no longer ignored, the lessons move.
      const mappings = [{ match: '{*}[{topic}]/{lang}.md', path: '/lessons/ge/{lang}/{topic}' }];
      const other = await core.sources.mappingsCheck({ site: 'a', source: 'ge', mappings });
      const [checked] = other.sources;
      assert.deepEqual(checked.documents.map((d) => [d.document, d.before, d.after, d.outcome]), [
        ['1. Сигналы [signals]/ka.md', '/lessons/ge/signals/ka', '/lessons/ge/ka/signals', 'page'],
        ['1. Сигналы [signals]/ru.md', '/lessons/ge/signals/ru', '/lessons/ge/ru/signals', 'page'],
        ['README.md', null, null, 'unmapped'],
      ]);
      assert.deepEqual(checked.diagnostics.map((d) => [d.file, d.code]), [['README.md', 'SOURCE_PATH_UNMAPPED']]);
      assert.equal(checked.errors, 1);
      // Every rule is tried: a rule an earlier one hides and a rule that fits nothing are warnings.
      const ordered = [
        { match: '{*}[{topic}]/{lang}.md', path: '/lessons/ge/{topic}/{lang}' },
        { match: '{*}[{topic}]/ru.md', path: '/ru/{topic}' },
        { match: 'notes.md', ignore: true },
        { match: 'README.md', ignore: true },
      ];
      const [coverage] = (await core.sources.mappingsCheck({ site: 'a', source: 'ge', mappings: ordered })).sources;
      assert.deepEqual(coverage.rules.map((r) => [r.rule, r.documents, r.shadowed, r.shadowedBy, r.example]), [
        [1, 2, 0, [], null],
        [2, 0, 1, [1], '1. Сигналы [signals]/ru.md'],
        [3, 0, 0, [], null],
        [4, 1, 0, [], null],
      ]);
      assert.deepEqual(coverage.diagnostics.map((d) => [d.code, d.severity, d.field]), [
        ['MAPPINGS_RULE_SHADOWED', 'warning', 'rule 2'],
        ['MAPPINGS_RULE_UNUSED', 'warning', 'rule 3'],
      ]);
      assert.equal(coverage.errors, 0);
      const broken = await core.sources.mappingsCheck({ site: 'a', source: 'ge', mappings: [{ match: '{a}{b}.md' }] });
      assert.match(broken.sources[0].ruleProblems[0], /two placeholders in a row/);
    } finally {
      await closeCore(runtime);
    }
  });
});
