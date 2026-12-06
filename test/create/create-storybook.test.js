// `foliwake create --storybook` (create-foliwake's Storybook layer) with this engine's `blocks render`:
// the generated Storybook configuration reads the manifest that `blocks render` writes, and the block
// kit it aliases is this engine's site-kit. create-foliwake's own tests cover the files and versions.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

import { CLI, REPO, workspace } from './helpers.js';

const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const same = (a, b) => readFileSync(a).equals(readFileSync(b));

function createWithStorybook(w) {
  const args = ['create', 'site', '--template', 'examples', '--storybook', '--no-git', '--no-interactive'];
  return spawnSync(process.execPath, [CLI, ...args, '--no-connect'], { cwd: w.cwd, encoding: 'utf8', env: w.env });
}

test('create --storybook, then blocks render: the configuration loads the render manifest', async () => {
  const w = await workspace();
  cleanups.push(w.remove);
  const created = createWithStorybook(w);
  assert.equal(created.status, 0, created.stderr + created.stdout);
  const target = path.join(w.cwd, 'site');
  assert.ok(!existsSync(path.join(target, 'node_modules')), 'no npm install without a terminal');
  const main = pathToFileURL(path.join(target, '.storybook/main.js')).href;
  const missing = /\.foliwake\/stories\/manifest\.json is missing: run `foliwake blocks render` first/;
  await assert.rejects(import(`${main}?before`), missing);
  const render = spawnSync(process.execPath, [CLI, 'blocks', 'render'], { cwd: target, encoding: 'utf8', env: w.env });
  assert.equal(render.status, 0, render.stderr);
  const config = (await import(`${main}?after`)).default;
  assert.equal(config.framework.name, '@storybook/html-vite');
  assert.deepEqual(config.stories, [{ directory: '../.foliwake/stories', files: '*.stories.js' }]);
  const stories = json(path.join(target, '.foliwake/stories/manifest.json')).blocks.map((b) => b.stories);
  assert.deepEqual(stories, ['note.stories.js', 'quiz.stories.js', 'steps.stories.js']);
  for (const file of stories) assert.ok(existsSync(path.join(target, '.foliwake/stories', file)), file);
  const preview = readFileSync(path.join(target, '.storybook/preview.js'), 'utf8');
  assert.match(preview, /import '\.\.\/styles\/styles\.css';/);
  // Blocks import block-kit as `@foliwake/block-kit`: blocks render copies it, the configuration aliases it there.
  const kitCopy = path.join(target, '.foliwake/stories/_foliwake/block-kit.js');
  assert.ok(same(kitCopy, path.join(REPO, 'site-kit/block-kit.js')));
  const litCopy = path.join(target, '.foliwake/stories/_foliwake/lit-html.js');
  assert.ok(same(litCopy, path.join(REPO, 'site-kit/lit-html.js')));
  const vite = await config.viteFinal({ resolve: { alias: { '@app': '/app' } } });
  assert.deepEqual(vite.resolve.alias[0], { find: '@app', replacement: '/app' }, 'existing aliases kept');
  const kit = vite.resolve.alias.at(-1);
  assert.equal('@foliwake/block-kit'.replace(kit.find, kit.replacement), kitCopy);
  const onlyBare = !kit.find.test('@foliwake/block-kit-ui') && !kit.find.test('./@foliwake/block-kit');
  assert.ok(onlyBare, 'only the bare specifier');
  // /components is static only in a static build: in `storybook dev` it would shadow the block modules Vite
  // transforms.
  const staticBuild = [{ from: '../components', to: '/components' }];
  assert.deepEqual(config.staticDirs([], { configType: 'PRODUCTION' }), staticBuild);
  assert.deepEqual(config.staticDirs([], { configType: 'DEVELOPMENT' }), []);
});
