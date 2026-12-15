// A local Markdown source whose folder is missing: every command that reads the pages of the site stops
// with the source and its folder, instead of going on as if the source had no pages.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { toCoreFailure } from '../../dist/core/index.js';
import { openWorkingFolder } from '../../dist/sources/working-folder.js';
import { removeDir, tempDir } from './helpers.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const COMMAND_TIMEOUT_MS = 30_000;
const PAGE = '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n';

const folderSource = (id, owns, root) => ({ id, plugin: 'local-markdown', owns: [owns], settings: { root } });
const HOME = folderSource('content', '=/', './content');
const MISSING = folderSource('other', '/o', './nothing-here');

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

  test('the folder is there: dev starts and serves both sources', async () => {
    const cwd = await project('present', [HOME, MISSING]);
    await mkdir(path.join(cwd, 'nothing-here'));
    const checked = await run(cwd, 'page', 'check');
    assert.equal(checked.code, 0, `an empty folder is no mistake: ${checked.text}`);
    const server = spawn(process.execPath, [CLI, 'dev', '--port', '0'], { cwd, env });
    const timer = setTimeout(() => server.kill('SIGKILL'), COMMAND_TIMEOUT_MS);
    try {
      let output = '';
      for await (const chunk of server.stdout) {
        output += chunk;
        if (output.includes('Working files:')) break;
      }
      assert.match(output, /Working files: http/);
    } finally {
      clearTimeout(timer);
      server.kill('SIGKILL');
    }
  });

  test('a file in place of the folder is named as one', async () => {
    const file = path.join(dir, 'a-file');
    await writeFile(file, 'x');
    const source = folderSource('other', '/o', file);
    await assert.rejects(openWorkingFolder(source), (error) => {
      assert.equal(error.code, 'SOURCE_FOLDER_MISSING');
      assert.match(error.message, /source "other".*a-file is not a folder/);
      return true;
    });
    await rm(file);
  });

  test('an answer for another computer names the source, never the folder of the server', async () => {
    const source = folderSource('other', '/o', path.join(dir, 'server-folder'));
    const error = await openWorkingFolder(source).catch((caught) => caught);
    const { code, message } = toCoreFailure(error).coreError;
    assert.equal(code, 'SOURCE_FOLDER_MISSING');
    assert.match(message, /source "other"/);
    assert.match(message, /does not exist/);
    assert.ok(!message.includes('server-folder') && !message.includes(dir), message);
  });
});
