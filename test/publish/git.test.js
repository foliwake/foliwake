// Git capture: pinned SHA, clean inputs,
// bytes read from the commit, never from the working tree.
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { captureRevision } from '../../dist/publish/git.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, git, gitInit, makeWorkspace, open, readJson } from './helpers.js';

after(cleanupAll);

const appendCss = (label) => (text) => `${text}\n/* ${label} */\n`;

test('not a git repository → CODE_SOURCE_NOT_GIT for init and prepareCode; nothing written', async () => {
  const ws = await makeWorkspace({ git: false });
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  for (const result of [await publisher.init({}), await publisher.prepareCode({})]) {
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'CODE_SOURCE_NOT_GIT');
    assert.match(result.message, /git init/);
  }
  assert.deepEqual(store.keys(), []);
  publisher.close();
});

test('repository without commits or unknown revision → CODE_REVISION_NOT_FOUND', async () => {
  const ws = await makeWorkspace({ git: false });
  gitInit(ws);
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  assert.equal((await publisher.prepareCode({})).code, 'CODE_REVISION_NOT_FOUND');
  commitCode(ws);
  assert.equal((await publisher.prepareCode({ rev: 'no-such-branch' })).code, 'CODE_REVISION_NOT_FOUND');
  assert.equal((await publisher.prepareCode({ rev: '--output=/tmp/x' })).code, 'PUBLISH_BAD_REQUEST');
  assert.deepEqual(store.keys(), []);
  publisher.close();
});

test('dirty inputs are refused (staged, unstaged, untracked), listing the paths; nothing written', async () => {
  const cases = [
    ['unstaged', 'styles/styles.css', async (ws) => editFile(ws, 'styles/styles.css', appendCss('unstaged'))],
    [
      'staged',
      'components/accordion/accordion.css',
      async (ws) => {
        await editFile(ws, 'components/accordion/accordion.css', appendCss('staged'));
        git(ws, 'add', 'components/accordion/accordion.css');
      },
    ],
    [
      'untracked',
      'scripts/extra.js',
      async (ws) => writeFile(path.join(ws, 'scripts/extra.js'), 'export const x = 1;\n'),
    ],
  ];
  for (const [label, file, dirty] of cases) {
    const ws = await makeWorkspace();
    await dirty(ws);
    const store = createMemoryStore();
    const publisher = await open(ws, store);
    for (const result of [await publisher.prepareCode({}), await publisher.init({})]) {
      assert.equal(result.state, 'failed', label);
      assert.equal(result.code, 'CODE_INPUTS_DIRTY', label);
      assert.ok(result.message.includes(file), `${label}: message names ${file}`);
      assert.match(result.message, new RegExp(`\\(${label}\\)`), label);
      assert.deepEqual(result.diagnostics.map((d) => d.file), [file], label);
    }
    assert.deepEqual(store.keys(), [], `${label}: nothing uploaded`);
    publisher.close();
  }
});

test('content/ and other non-input changes never block capture; non-input files are not captured', async () => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'components/README.md'), '# notes\n');
  await writeFile(path.join(ws, 'components/.hidden.js'), 'export {};\n');
  await mkdir(path.join(ws, 'styles/.cache'), { recursive: true });
  await writeFile(path.join(ws, 'styles/.cache/x.css'), 'a{}\n');
  commitCode(ws, 'non-input files');
  await editFile(ws, 'content/index.md', (t) => `${t}\nDraft text.\n`); // untracked + edited Markdown
  await writeFile(path.join(ws, 'notes.txt'), 'scratch\n');
  const captured = await captureRevision({ cwd: ws });
  assert.equal(captured.sourceRevision, `git:${git(ws, 'rev-parse', 'HEAD')}`);
  const files = [...captured.files.keys()];
  assert.ok(files.includes('styles/styles.css'));
  assert.ok(files.every((f) => /^(components|scripts|styles)\//.test(f) && /\.(js|css|json)$/.test(f) && !f.split('/').some((s) => s.startsWith('.'))));
  assert.ok(!files.includes('components/README.md'));
  assert.ok(!files.includes('components/.hidden.js'));
});

test('working-tree edits after the SHA is pinned never enter the artifact', async () => {
  const ws = await makeWorkspace();
  const committed = await readFile(path.join(ws, 'styles/styles.css'));
  const store = createMemoryStore();
  const publisher = await open(ws, store, {
    hooks: {
      // Runs after rev-parse and the clean check, before any blob is read.
      afterCodePin: async () => {
        await editFile(ws, 'styles/styles.css', appendCss('edited after pin'));
        await writeFile(path.join(ws, 'scripts/late.js'), 'export {};\n');
      },
    },
  });
  const result = await publisher.prepareCode({});
  assert.equal(result.state, 'done', JSON.stringify(result));
  const record = await readJson(store, `code-releases/${result.codeRelease}.json`);
  assert.equal(record.files['scripts/late.js'], undefined);
  const css = await store.get(`code/${result.codeRelease}/styles/styles.css`);
  assert.deepEqual(css.body, committed);
  assert.doesNotMatch(css.body.toString('utf8'), /edited after pin/);
  publisher.close();
});

test('an older revision is read from its commit, not from the (newer) working tree', async () => {
  const ws = await makeWorkspace();
  const first = git(ws, 'rev-parse', 'HEAD');
  const firstCss = Buffer.from(git(ws, 'show', `${first}:styles/styles.css`) + '\n');
  await editFile(ws, 'styles/styles.css', appendCss('second'));
  commitCode(ws, 'second');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const older = await publisher.prepareCode({ rev: first });
  const newer = await publisher.prepareCode({});
  assert.equal(older.sourceRevision, `git:${first}`);
  assert.notEqual(older.codeRelease, newer.codeRelease);
  const css = (await store.get(`code/${older.codeRelease}/styles/styles.css`)).body;
  assert.equal(css.toString('utf8').trimEnd(), firstCss.toString('utf8').trimEnd());
  assert.doesNotMatch(css.toString('utf8'), /second/);
  publisher.close();
});

test('an unpushed local commit (no remote at all) is a valid source', async () => {
  const ws = await makeWorkspace();
  assert.equal(git(ws, 'remote'), '');
  await editFile(ws, 'styles/styles.css', appendCss('local only'));
  const sha = commitCode(ws, 'local only');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const result = await publisher.prepareCode({});
  assert.equal(result.state, 'done');
  assert.equal(result.sourceRevision, `git:${sha}`);
  publisher.close();
});

test('a deleted-but-committed input is captured from the commit (deletion in the working tree is dirty)', async () => {
  const ws = await makeWorkspace();
  await rm(path.join(ws, 'styles/styles.css'));
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const result = await publisher.prepareCode({});
  assert.equal(result.code, 'CODE_INPUTS_DIRTY');
  assert.match(result.message, /styles\/styles\.css \(unstaged\)/);
  publisher.close();
});
