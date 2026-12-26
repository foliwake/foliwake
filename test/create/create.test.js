// `foliwake create` is @foliwake/cli's command, which runs create-foliwake. create-foliwake's own
// tests cover its questions, flags, destination rules and Git step. Here: create-foliwake's
// starters pass this engine's code-release and page checks in every combination, this engine's
// code release keeps the vendored React with its license, and the engine CLI runs `create`.
// No store needed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { projectFiles } from 'create-foliwake';

import { buildCodeRelease } from '../../dist/publish/code.js';
import { engineProblems, releaseInputs } from './engine-check.js';
import { CLI, REPO, workspace } from './helpers.js';

const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
async function ws() {
  const w = await workspace();
  cleanups.push(w.remove);
  return w;
}

const TARGET = '/tmp/x';
const TEMPLATES = ['minimal', 'examples'];
const REACT_FILES = [
  'components/poll/poll.css',
  'components/poll/poll.example.md',
  'components/poll/poll.js',
  'components/poll/poll.json',
  'scripts/react-view.js',
  'scripts/vendor/react.LICENSE.txt',
  'scripts/vendor/react.js',
];

const planned = (template, options = {}) => projectFiles({ template, target: TARGET, siteId: null, ...options });
const fileOf = (files, name) => files.find((file) => file.path === name);
const replaced = (files, name, text) => files.map((f) => (f.path === name ? { ...f, bytes: Buffer.from(text) } : f));

test("create-foliwake's starters pass this engine's code-release and page checks in every combination", async () => {
  for (const template of TEMPLATES) {
    for (const react of [false, true]) {
      for (const storybook of [false, true]) {
        const files = await planned(template, { react, storybook });
        assert.deepEqual(await engineProblems(files), [], `${template}, react ${react}, storybook ${storybook}`);
      }
    }
  }
});

test('the engine check catches a broken starter: no loader, a bare import, a page that does not fit', async () => {
  const files = await planned('examples');
  const withoutLoader = files.filter((f) => f.path !== 'scripts/components.js');
  const missing = /code release: missing required file scripts\/components\.js/;
  assert.ok((await engineProblems(withoutLoader)).some((p) => missing.test(p)));
  const lodash = "import x from 'lodash';\nexport default function init() {}\n";
  const badImport = replaced(files, 'components/quiz/quiz.js', lodash);
  assert.ok((await engineProblems(badImport)).some((p) => /code release: .*"lodash" is not relative/.test(p)));
  // The page opts in to blocks-v3, as the starter's pages do: create-foliwake's site.yaml names no default.
  const frontMatter = '---\nid: home\npath: /\ntitle: Home\nauthoring: blocks-v3\n---\n';
  const page = `${frontMatter}\n# Home\n\n:::note\n\n### Only a title\n\n:::\n`;
  const badPage = replaced(files, 'content/index.md', page);
  const unfit = /^pages: content\/index\.md:\d+:\d+ error BLOCKS_CONTENT_UNEXPECTED note: /;
  assert.ok(
    (await engineProblems(badPage)).some((p) => unfit.test(p)),
    'a page that does not fit its block',
  );
});

test("React: its files only with react; the engine's release keeps React's whole license", async () => {
  for (const template of TEMPLATES) {
    const plain = await planned(template);
    assert.ok(!plain.some((f) => REACT_FILES.includes(f.path)), template);
    const files = await planned(template, { react: true });
    assert.deepEqual(
      files
        .filter((f) => REACT_FILES.includes(f.path))
        .map((f) => f.path)
        .sort(),
      REACT_FILES,
    );
    const inputs = releaseInputs(files);
    assert.ok(inputs.has('scripts/vendor/react.js'));
    assert.ok(!inputs.has('scripts/vendor/react.LICENSE.txt'), 'the license stays in the repository only');
    const build = await buildCodeRelease({ inputs, htmlContract: 2 });
    assert.equal(build.problems, undefined, JSON.stringify(build.problems));
    assert.ok(build.record.files['scripts/vendor/react.js'] && build.record.files['_foliwake/block-kit.js']);
    // The released script carries React's MIT license (a legal comment), since the .txt stays behind.
    const released = build.files.get('scripts/vendor/react.js').toString('utf8');
    const banner = released.slice(0, released.indexOf('*/') + 2);
    assert.ok(banner.startsWith('/*!'), 'a preserved legal comment');
    const license = fileOf(files, 'scripts/vendor/react.LICENSE.txt').bytes.toString('utf8').trim().split('\n');
    const comment = banner.split('\n').map((line) => line.replace(/^ \* ?/, ''));
    for (const line of license) assert.ok(comment.includes(line), `license line in the released file: ${line}`);
  }
});

test('a new project keeps the local state of the engine out of Git, the drafts of pictures with it', async () => {
  for (const template of TEMPLATES) {
    const ignored = fileOf(await planned(template), '.gitignore')
      .bytes.toString('utf8')
      .split('\n');
    assert.ok(ignored.includes('.foliwake/'), template);
  }
});

test("the engine's sample loader is create-foliwake's starter loader (no drift)", async () => {
  const starter = fileOf(await planned('minimal'), 'scripts/components.js').bytes.toString('utf8');
  assert.equal(readFileSync(path.join(REPO, 'scripts/components.js'), 'utf8'), starter);
});

test('through the CLI: -h, refused values exit 2, a non-empty folder is refused, listed in the main help', async () => {
  const w = await ws();
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: w.cwd, env: w.env, encoding: 'utf8' });
  const help = cli('create', '-h');
  assert.equal(help.status, 0, help.stderr);
  for (const flag of ['git', 'react', 'storybook', 'connect', 'interactive'])
    assert.match(help.stdout, new RegExp(`--\\[no-\\]${flag}`));
  assert.match(help.stdout, /--template=<value>/);
  assert.equal(cli('create', 'x', '--site', 'Bad_ID').status, 2);
  assert.equal(cli('create', 'x', '--overwrite', '--keep-existing').status, 2);
  // Any lower-case name may be a demo of the showroom, which is asked for over the network; this one cannot be.
  assert.equal(cli('create', 'x', '--template', 'Not_A_Demo').status, 2);
  assert.equal(cli('create', 'x', '--no-connect', '--create-site').status, 2);
  const created = cli('create', 'cli-site', '--no-git', '--no-interactive', '--no-connect');
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /Created cli-site \(template minimal, create-foliwake \d+\.\d+\.\d+/);
  const again = cli('create', 'cli-site', '--no-interactive', '--no-connect');
  assert.equal(again.status, 2);
  assert.match(again.stderr, /cli-site is not empty/);
  const main = cli('--help').stdout;
  assert.match(main, /COMMANDS\n(?:.*\n)*? {2}create {2,}/, 'listed among the top-level commands of the main help');
  await rm(path.join(w.cwd, 'cli-site'), { recursive: true });
});

test('through the CLI: --react and --storybook add their files only when asked', async () => {
  const w = await ws();
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: w.cwd, encoding: 'utf8', env: w.env });
  const create = (folder, ...flags) => cli('create', folder, '--no-git', '--no-interactive', '--no-connect', ...flags);
  assert.equal(create('with', '--react', '--storybook').status, 0);
  for (const file of [...REACT_FILES, '.storybook/main.js'])
    assert.ok(existsSync(path.join(w.cwd, 'with', file)), file);
  assert.equal(create('without', '--no-react', '--no-storybook').status, 0);
  assert.ok(!existsSync(path.join(w.cwd, 'without/scripts/vendor')));
  assert.ok(!existsSync(path.join(w.cwd, 'without/.storybook')));
  assert.ok(!existsSync(path.join(w.cwd, 'with/node_modules')), 'no npm install without a terminal');
});
