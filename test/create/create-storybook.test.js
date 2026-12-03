// `foliwake create --storybook`: Storybook for the blocks as an
// opt-in overlay (starters/storybook/) with exact npm versions; create never runs
// npm. The generated configuration reads the manifest of `foliwake blocks render`.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { parse as parseYaml } from 'yaml';

import { projectFiles } from '../../dist/create/files.js';
import { projectProblems } from '../../dist/create/validate.js';
import { CLI, REPO, plainIO, runCreate, workspace } from './helpers.js';

const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('the Storybook files are added only with --storybook; the project still passes its checks', async () => {
  for (const template of ['minimal', 'examples']) {
    const plain = await projectFiles({ template, target: '/tmp/x', siteId: null });
    assert.ok(!plain.some((f) => f.path.startsWith('.storybook/')), template);
    assert.equal(JSON.parse(plain.find((f) => f.path === 'package.json').bytes).devDependencies, undefined);
    const withStorybook = await projectFiles({ template, target: '/tmp/x', siteId: null, storybook: true });
    assert.deepEqual(withStorybook.filter((f) => f.path.startsWith('.storybook/')).map((f) => f.path), ['.storybook/main.js', '.storybook/preview.js', '.storybook/run.mjs']);
    // pnpm runs no dependency build scripts unless approved; pnpm 11 fails the install on esbuild's
    // (ERR_PNPM_IGNORED_BUILDS). The approval for pnpm >= 10.26 / 11 (allowBuilds) and older 10 (onlyBuiltDependencies).
    assert.ok(!plain.some((f) => f.path === 'pnpm-workspace.yaml'), template);
    const workspace = parseYaml(withStorybook.find((f) => f.path === 'pnpm-workspace.yaml').bytes.toString('utf8'));
    assert.deepEqual(workspace, { allowBuilds: { esbuild: true }, onlyBuiltDependencies: ['esbuild'] });
    assert.deepEqual(await projectProblems(withStorybook), [], template);
    const manifest = JSON.parse(withStorybook.find((f) => f.path === 'package.json').bytes);
    assert.deepEqual(manifest.devDependencies, { '@storybook/html-vite': '10.6.3', storybook: '10.6.3', vite: '8.3.5' });
    assert.equal(manifest.scripts.stories, 'node .storybook/run.mjs');
    const readme = (files) => files.find((f) => f.path === 'README.md').bytes.toString('utf8');
    assert.match(readme(withStorybook), /`npm install && npm run stories`/);
    assert.doesNotMatch(readme(plain), /npm run stories|\{\{/);
    for (const version of Object.values(manifest.devDependencies)) assert.match(version, /^\d+\.\d+\.\d+$/, 'exact versions');
  }
});

test('create --storybook: the files, the next step, no npm; the configuration loads the render manifest', async () => {
  const w = await workspace();
  cleanups.push(w.remove);
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'site', template: 'examples', storybook: true, git: false }, run.io), 0, run.err());
  assert.match(run.out(), /npm install && npm run stories/);
  const target = path.join(w.cwd, 'site');
  assert.ok(!existsSync(path.join(target, 'node_modules')), 'create does not run npm');
  const main = pathToFileURL(path.join(target, '.storybook/main.js')).href;
  await assert.rejects(import(`${main}?before`), /\.foliwake\/stories\/manifest\.json is missing: run `foliwake blocks render` first/);
  const render = spawnSync(process.execPath, [CLI, 'blocks', 'render'], { cwd: target, encoding: 'utf8', env: { ...w.env } });
  assert.equal(render.status, 0, render.stderr);
  const config = (await import(`${main}?after`)).default;
  assert.equal(config.framework.name, '@storybook/html-vite');
  assert.deepEqual(config.stories, [{ directory: '../.foliwake/stories', files: '*.stories.js' }]);
  const stories = json(path.join(target, '.foliwake/stories/manifest.json')).blocks.map((b) => b.stories);
  assert.deepEqual(stories, ['note.stories.js', 'quiz.stories.js', 'steps.stories.js']);
  for (const file of stories) assert.ok(existsSync(path.join(target, '.foliwake/stories', file)));
  assert.match(readFileSync(path.join(target, '.storybook/preview.js'), 'utf8'), /import '\.\.\/styles\/styles\.css';/);
  // Blocks import block-kit as `@foliwake/block-kit`: blocks render copies it (with its lit-html), the configuration aliases the import there.
  const kitCopy = path.join(target, '.foliwake/stories/_foliwake/block-kit.js');
  assert.ok(readFileSync(kitCopy).equals(readFileSync(path.join(REPO, 'site-kit/block-kit.js'))));
  assert.ok(readFileSync(path.join(target, '.foliwake/stories/_foliwake/lit-html.js')).equals(readFileSync(path.join(REPO, 'site-kit/lit-html.js'))));
  const vite = await config.viteFinal({ resolve: { alias: { '@app': '/app' } } });
  assert.deepEqual(vite.resolve.alias[0], { find: '@app', replacement: '/app' }, 'existing aliases kept');
  const kit = vite.resolve.alias.at(-1);
  assert.equal('@foliwake/block-kit'.replace(kit.find, kit.replacement), kitCopy);
  assert.ok(!kit.find.test('@foliwake/block-kit-ui') && !kit.find.test('./@foliwake/block-kit'), 'only the bare specifier');
  // /components is static only in a static build: in `storybook dev` it would shadow the block modules Vite transforms.
  assert.deepEqual(config.staticDirs([], { configType: 'PRODUCTION' }), [{ from: '../components', to: '/components' }]);
  assert.deepEqual(config.staticDirs([], { configType: 'DEVELOPMENT' }), []);
});

test('through the CLI: --storybook and --no-storybook', async () => {
  const w = await workspace();
  cleanups.push(w.remove);
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: w.cwd, encoding: 'utf8', env: w.env });
  assert.equal(cli('create', 'with', '--storybook', '--no-git').status, 0);
  assert.ok(existsSync(path.join(w.cwd, 'with/.storybook/main.js')));
  assert.equal(cli('create', 'without', '--no-storybook', '--no-git').status, 0);
  assert.ok(!existsSync(path.join(w.cwd, 'without/.storybook')));
});
