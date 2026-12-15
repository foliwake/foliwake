// A local Markdown source whose folder is missing: every command that reads the pages of the site stops
// with the source and its folder, instead of going on as if the source had no pages.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { removeDir, tempDir } from './helpers.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const COMMAND_TIMEOUT_MS = 30_000;
const PAGE = '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n';
const NOTE = '---\nid: note\npath: /o/note\ntitle: Note\n---\n\n# Note\n';

const folderSource = (id, owns, root) => ({ id, plugin: 'local-markdown', owns: [owns], settings: { root } });
const HOME = folderSource('content', '=/', './content');
const MISSING = folderSource('other', '/o', './nothing-here');

/** Runs `use` with the address of a `dev` server of `cwd`, which is gone afterwards. */
async function withDev(cwd, env, use) {
  const server = spawn(process.execPath, [CLI, 'dev', '--port', '0'], { cwd, env });
  const timer = setTimeout(() => server.kill('SIGKILL'), COMMAND_TIMEOUT_MS);
  try {
    let output = '';
    for await (const chunk of server.stdout) {
      output += chunk;
      if (output.includes('Press Ctrl+C')) break;
    }
    const origin = /Working files: (http:\/\/[^/]+)\//.exec(output)?.[1];
    assert.ok(origin, output);
    await use(origin);
  } finally {
    clearTimeout(timer);
    server.kill('SIGKILL');
  }
}

describe('a content folder that does not exist', () => {
  let dir;
  let env;
  before(async () => {
    dir = await tempDir('missing-folder');
    env = { ...process.env, NODE_NO_WARNINGS: '1', FOLIWAKE_CONFIG_DIR: path.join(dir, 'settings') };
    delete env.FOLIWAKE_CONFIG;
  });
  after(() => removeDir(dir));

  async function project(name, sources) {
    const cwd = path.join(dir, name);
    await mkdir(path.join(cwd, 'content'), { recursive: true });
    await writeFile(path.join(cwd, 'content', 'index.md'), PAGE);
    const site = { id: 'demo', code: { root: REPO, repository: null }, sources, stateDir: '.foliwake/state' };
    await writeFile(path.join(cwd, 'foliwake.config.json'), JSON.stringify({ version: 1, sites: [site] }));
    return cwd;
  }

  const run = (cwd, ...args) =>
    new Promise((resolve) => {
      const options = { cwd, env, timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL' };
      execFile(process.execPath, [CLI, ...args], options, (error, stdout, stderr) => {
        resolve({ code: error ? error.code : 0, text: `${stdout}\n${stderr}`.replace(/\s*›?\s*\n\s*›?\s*/g, ' ') });
      });
    });

  function assertNamed({ code, text }, cwd) {
    assert.equal(code, 1, text);
    assert.match(text, /SOURCE_FOLDER_MISSING/);
    assert.match(text, /source "other"/);
    assert.ok(text.replace(/\s/g, '').includes(path.join(cwd, 'nothing-here').replace(/\s/g, '')), text);
    assert.match(text, /does not exist/);
  }

  for (const [layout, sources] of [
    ['one of two sources', [HOME, MISSING]],
    ['the only source', [MISSING]],
  ]) {
    test(`${layout}: dev does not start, page check fails`, async () => {
      const cwd = await project(layout.replaceAll(' ', '-'), sources);
      assertNamed(await run(cwd, 'dev', '--port', '0'), cwd);
      assertNamed(await run(cwd, 'page', 'check'), cwd);
    });
  }

  test('dev with one source keeps running when its folder goes, and serves it again when it is back', async () => {
    const cwd = await project('running', [HOME]);
    const content = path.join(cwd, 'content');
    await withDev(cwd, env, async (origin) => {
      const statusIs = async (status) => {
        const deadline = Date.now() + 15_000;
        while ((await fetch(`${origin}/`)).status !== status) {
          assert.ok(Date.now() < deadline, `the page never answered ${status}`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      };
      await statusIs(200);
      await rename(content, `${content}-away`);
      await statusIs(404);
      await rename(`${content}-away`, content);
      await statusIs(200);
    });
  });

  test('the folder is there: dev starts and serves both sources', async () => {
    const cwd = await project('present', [HOME, MISSING]);
    await mkdir(path.join(cwd, 'nothing-here'));
    const checked = await run(cwd, 'page', 'check');
    assert.equal(checked.code, 0, `an empty folder is no mistake: ${checked.text}`);
    await writeFile(path.join(cwd, 'nothing-here', 'note.md'), NOTE);
    await withDev(cwd, env, async (origin) => {
      assert.match(await (await fetch(`${origin}/`)).text(), /<h1>Home<\/h1>/);
      assert.match(await (await fetch(`${origin}/o/note`)).text(), /<h1>Note<\/h1>/);
    });
  });
});
