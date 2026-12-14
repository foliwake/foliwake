// The `embed` component in `foliwake page check` and `foliwake dev` (content-components.md §4.9): an address of
// a listed service renders the click-to-load link (and the shell loads the frontend's embed component); an address
// of another service is a page problem with its line, column and fix, in check and on the dev page.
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
    const { stdout } = await run(process.execPath, [CLI, 'page', 'check', '--config', file], { cwd, timeout: 120_000 });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.code, stdout: error.stdout };
  }
}

const page = (url) =>
  ['---', 'id: video', 'path: /video', 'title: Video', '---', '# Video', '', '```component', 'name: embed']
    .concat([`url: ${url}`, 'title: How to water a bed', '```', ''])
    .join('\n');

describe('embed in check and dev', () => {
  let workspace;
  const file = () => path.join(workspace.cwd, 'content', 'video.md');

  before(async () => {
    workspace = await createWorkspace();
  });

  after(async () => {
    await workspace.remove();
  });

  test('check: a listed service passes; another service is COMPONENT_EMBED_PROVIDER with its fix', async () => {
    await writeFile(file(), page('https://youtu.be/dQw4w9WgXcQ'));
    const good = await check(workspace.cwd);
    assert.equal(good.code, 0, good.stdout);
    assert.doesNotMatch(good.stdout, /COMPONENT_EMBED/);

    await writeFile(file(), page('https://example.com/video.mp4'));
    const bad = await check(workspace.cwd);
    assert.equal(bad.code, 1, bad.stdout);
    assert.match(bad.stdout, /content\/video\.md:10:6 error COMPONENT_EMBED_PROVIDER embed url: /);
    assert.match(bad.stdout, /fix: Use the address of a YouTube or Vimeo video/);
  });

  test('dev: the page has the click-to-load link and the embed component; a problem shows its fix', async () => {
    const app = await startServer(workspace);
    try {
      await writeFile(file(), page('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
      const res = await get(app.origin, '/video');
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.match(html, /<div data-component="embed" class="embed" data-provider="youtube" data-ratio="16\/9"/);
      assert.match(html, /data-embed-src="https:\/\/www\.youtube-nocookie\.com\/embed\/dQw4w9WgXcQ\?autoplay=1"/);
      assert.doesNotMatch(html, /<iframe/);
      assert.equal((await get(app.origin, '/components/embed/embed.js')).status, 200);

      await writeFile(file(), page('https://example.com/video.mp4'));
      const problem = await get(app.origin, '/video');
      const text = await problem.text();
      assert.match(text, /COMPONENT_EMBED_PROVIDER/);
      assert.match(text, /Use the address of a YouTube or Vimeo video/);
    } finally {
      await app.close();
    }
  });

  test('dev: a frontend that declares embed without its script is reported with the "js": true fix', async () => {
    const descriptorFile = 'components/components.json';
    const original = await workspace.read(descriptorFile);
    const cssOnly = JSON.parse(original);
    cssOnly.components.embed = { css: true, js: false };
    await workspace.write(descriptorFile, JSON.stringify(cssOnly));
    await writeFile(file(), page('https://youtu.be/dQw4w9WgXcQ'));
    const app = await startServer(workspace);
    try {
      assert.equal((await get(app.origin, '/video')).status, 200, 'the page is still shown');
      const text = (await (await get(app.origin, '/_dev/diagnostics')).text()).replaceAll('&quot;', '"');
      assert.match(text, /CODE_COMPONENT_NOT_DECLARED/);
      assert.match(text, /"embed" is declared in components\/components\.json without "js": true/);
      assert.match(text, /Set "js": true for "embed"/);
    } finally {
      await app.close();
      await workspace.write(descriptorFile, original);
    }
  });
});
