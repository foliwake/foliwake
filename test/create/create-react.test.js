// `foliwake create --react`: React support as an opt-in layer
// (starters/react/: the React example block `poll`) plus the vendored React that the
// engine build makes from its exact-pinned react and react-dom (tools/build.mjs →
// dist/vendor/react/). create copies it into scripts/vendor/; nothing is downloaded.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

import { projectFiles } from '../../dist/create/files.js';
import { projectProblems } from '../../dist/create/validate.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { isCapturedInput } from '../../dist/publish/git.js';
import { CLI, KEY, REPO, plainIO, runCreate, terminalIO, workspace } from './helpers.js';

const cleanups = [];
after(() => Promise.all(cleanups.map((fn) => fn())));
const ws = async () => {
  const w = await workspace();
  cleanups.push(w.remove);
  return w;
};
const VENDOR = path.join(REPO, 'dist/vendor/react');
const REACT_FILES = ['components/poll/poll.css', 'components/poll/poll.example.md', 'components/poll/poll.js', 'components/poll/poll.json', 'scripts/react-view.js', 'scripts/vendor/react.LICENSE.txt', 'scripts/vendor/react.js'];
const pinned = (name) => JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')).devDependencies[name];

test('the engine build vendors React: one ES module from the exact-pinned react and react-dom, with its MIT license', async () => {
  for (const name of ['react', 'react-dom']) assert.match(pinned(name), /^\d+\.\d+\.\d+$/, `${name} is pinned exactly`);
  const source = readFileSync(path.join(VENDOR, 'react.js'), 'utf8');
  assert.ok(source.startsWith(`/*! React ${pinned('react')} and ReactDOM ${pinned('react-dom')} `), 'banner names the versions');
  assert.doesNotMatch(source, /\bimport\s*[\s{*("'`]|\bfrom\s*["'`]|process\.env|require\(/, 'self-contained: no imports, no Node globals');
  assert.ok(Buffer.byteLength(source) < 300_000, `minified (${Buffer.byteLength(source)} bytes)`);
  assert.equal(readFileSync(path.join(VENDOR, 'react.LICENSE.txt'), 'utf8'), readFileSync(path.join(REPO, 'node_modules/react/LICENSE'), 'utf8'));
  const react = await import(pathToFileURL(path.join(VENDOR, 'react.js')).href);
  assert.equal(react.version, pinned('react'));
  for (const name of ['createElement', 'createRoot', 'hydrateRoot', 'useState', 'useEffect', 'Fragment', 'createPortal']) assert.ok(react[name], name);
});

test('the React files are added only with react; every combination passes the checks; the vendored files are release inputs', async () => {
  for (const template of ['minimal', 'examples']) {
    const plain = await projectFiles({ template, target: '/tmp/x', siteId: null });
    assert.ok(!plain.some((f) => REACT_FILES.includes(f.path)), template);
    for (const storybook of [false, true]) {
      const files = await projectFiles({ template, target: '/tmp/x', siteId: null, react: true, storybook });
      assert.deepEqual(files.filter((f) => REACT_FILES.includes(f.path)).map((f) => f.path).sort(), REACT_FILES);
      assert.deepEqual(await projectProblems(files), [], `${template}, storybook ${storybook}`);
    }
    const files = await projectFiles({ template, target: '/tmp/x', siteId: null, react: true });
    assert.ok(files.find((f) => f.path === 'scripts/vendor/react.js').bytes.equals(readFileSync(path.join(VENDOR, 'react.js'))));
    const readme = (list) => list.find((f) => f.path === 'README.md').bytes.toString('utf8');
    assert.match(readme(files), /React is vendored: `scripts\/vendor\/react\.js`/);
    assert.doesNotMatch(readme(plain), /vendored|\{\{/);
    assert.equal(JSON.parse(files.find((f) => f.path === 'package.json').bytes).dependencies, undefined, 'no npm packages for React');
    // The code release carries the vendored React (scripts/ is captured) and resolves the poll's import of it.
    const inputs = new Map(files.filter((f) => isCapturedInput(f.path)).map((f) => [f.path, f.bytes]));
    assert.ok(inputs.has('scripts/vendor/react.js'));
    assert.ok(!inputs.has('scripts/vendor/react.LICENSE.txt'), 'the license stays in the repository only');
    const build = await buildCodeRelease({ inputs, htmlContract: 2 });
    assert.equal(build.problems, undefined, JSON.stringify(build.problems));
    assert.ok(build.record.files['scripts/vendor/react.js'] && build.record.files['_foliwake/block-kit.js']);
    // The released script itself carries React's whole MIT license (a legal comment), since the .txt stays behind.
    const released = build.files.get('scripts/vendor/react.js').toString('utf8');
    const banner = released.slice(0, released.indexOf('*/') + 2);
    assert.ok(banner.startsWith('/*!'), 'a preserved legal comment');
    const license = readFileSync(path.join(REPO, 'node_modules/react/LICENSE'), 'utf8').trim().split('\n');
    const comment = banner.split('\n').map((line) => line.replace(/^ \* ?/, ''));
    for (const line of license) assert.ok(comment.includes(line), `license line in the released file: ${line}`);
  }
});

test('create --react: the files and the next step; a terminal asks «Add React support?» (default No)', async () => {
  const w = await ws();
  const run = plainIO(w.cwd, w.env);
  assert.equal(await runCreate({ folder: 'site', template: 'examples', react: true, git: false }, run.io), 0, run.err());
  assert.match(run.out(), /Created site \(template examples, React, /);
  assert.match(run.out(), /foliwake blocks new <name> --react/);
  for (const file of REACT_FILES) assert.ok(existsSync(path.join(w.cwd, 'site', file)), file);
  const tests = spawnSync(process.execPath, ['--test', 'tests/site.test.mjs'], { cwd: path.join(w.cwd, 'site'), encoding: 'utf8', env: w.env });
  assert.equal(tests.status, 0, tests.stdout + tests.stderr);

  const yes = terminalIO(w.cwd, w.env, [[/Add React support\?/, `y${KEY.enter}`]]);
  assert.equal(await runCreate({ folder: 'asked', template: 'minimal', site: '', storybook: false, git: false }, yes.io), 0, yes.err() + yes.screen());
  assert.equal(yes.answered(), 1);
  assert.ok(existsSync(path.join(w.cwd, 'asked/scripts/vendor/react.js')));
  const no = terminalIO(w.cwd, w.env, [[/Add React support\?/, KEY.enter]]);
  assert.equal(await runCreate({ folder: 'declined', template: 'minimal', site: '', storybook: false, git: false }, no.io), 0, no.err() + no.screen());
  assert.ok(!existsSync(path.join(w.cwd, 'declined/scripts/vendor')));
  assert.ok(!existsSync(path.join(w.cwd, 'declined/components/poll')));
});

test('through the CLI: --react and --no-react', async () => {
  const w = await ws();
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: w.cwd, encoding: 'utf8', env: w.env });
  const help = cli('create', '-h');
  assert.match(help.stdout, /--\[no-\]react/);
  assert.equal(cli('create', 'with', '--react', '--no-git').status, 0);
  assert.ok(existsSync(path.join(w.cwd, 'with/scripts/vendor/react.js')));
  assert.ok(existsSync(path.join(w.cwd, 'with/components/poll/poll.js')));
  assert.equal(cli('create', 'without', '--no-react', '--no-git').status, 0);
  assert.ok(!existsSync(path.join(w.cwd, 'without/scripts/vendor')));
});
