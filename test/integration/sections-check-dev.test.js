// The site default in `check` and `dev`, from the same site code file: the working directory's site.yaml.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';

import { writeSiteConfig } from '../helpers/site-config.js';
import { PROJECT_ROOT, createWorkspace, get, startServer } from './helpers.js';

const run = promisify(execFile);
const CLI = path.join(PROJECT_ROOT, 'src/cli/foliwake.js');

async function check(cwd) {
  const { file } = await writeSiteConfig(cwd);
  try {
    const { stdout } = await run(process.execPath, [CLI, 'page', 'check', '--config', file], { cwd });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.code, stdout: error.stdout };
  }
}

const PAGE = '---\nid: sectioned\npath: /sectioned\ntitle: S\n---\n# S\n\nA\n\n---\n\nB\n';

describe('the site default in check and dev', () => {
  let workspace;

  before(async () => {
    workspace = await createWorkspace();
    await writeFile(path.join(workspace.cwd, 'content', 'sectioned.md'), PAGE);
  });

  after(async () => {
    await workspace.remove();
  });

  test('without site.yaml `---` is a rule and check reports nothing about sections', async () => {
    const { stdout } = await check(workspace.cwd);
    assert.doesNotMatch(stdout, /SECTION_/);
  });

  test('check reads site.yaml: section errors, warnings and an invalid file', async () => {
    await writeFile(path.join(workspace.cwd, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
    await writeFile(path.join(workspace.cwd, 'content', 'sectioned.md'), `${PAGE}\n---\n`);
    const empty = await check(workspace.cwd);
    assert.equal(empty.code, 0, empty.stdout);
    assert.match(empty.stdout, /content\/sectioned\.md:14:1 warning SECTION_EMPTY/);

    await writeFile(path.join(workspace.cwd, 'content', 'sectioned.md'), `${PAGE}\n---\n\n:::section-metadata\n\nstyle: dark\n\n:::\n`);
    const metadataOnly = await check(workspace.cwd);
    assert.equal(metadataOnly.code, 1);
    assert.match(metadataOnly.stdout, /content\/sectioned\.md:14:1 error SECTION_METADATA_ONLY/);

    await writeFile(path.join(workspace.cwd, 'content', 'sectioned.md'), `${PAGE}\nLine\n---\n`);
    const warned = await check(workspace.cwd);
    assert.match(warned.stdout, /content\/sectioned\.md:15:1 warning SECTION_SETEXT_HEADING/);

    await writeFile(path.join(workspace.cwd, 'site.yaml'), 'version: 1\nauthoring: nope\n');
    const invalid = await check(workspace.cwd);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stdout, /site\.yaml:1:1 error SITE_CONFIG_INVALID/);

    await writeFile(path.join(workspace.cwd, 'content', 'sectioned.md'), PAGE);
  });

  test('dev renders sections from site.yaml, and reads it again on the next request', async () => {
    await writeFile(path.join(workspace.cwd, 'site.yaml'), 'version: 1\nauthoring: blocks-v3\n');
    const app = await startServer(workspace);
    try {
      const sectioned = await get(app.origin, '/sectioned');
      assert.equal(sectioned.status, 200);
      assert.equal(((await sectioned.text()).match(/<section data-section/g) ?? []).length, 2);
      await writeFile(path.join(workspace.cwd, 'site.yaml'), 'version: 1\n');
      const plain = await get(app.origin, '/sectioned');
      assert.equal(((await plain.text()).match(/<section data-section/g) ?? []).length, 0);
    } finally {
      await app.close();
    }
  });
});
