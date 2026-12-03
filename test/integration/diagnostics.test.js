// Invalid content shows clear diagnostics (contract §7, §9) and the
// `check` command reports them in terminal form with a failing exit code.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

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

describe('diagnostics', () => {
  let workspace;
  let app;

  before(async () => {
    workspace = await createWorkspace();
    app = await startServer(workspace);
  });

  after(async () => {
    await app.close();
    await workspace.remove();
  });

  test('check passes on the demo project', async () => {
    const result = await check(workspace.cwd);
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /3 page\(s\) checked: 0 error\(s\), 0 warning\(s\)\./);
  });

  test('an unknown hero field gives a 500 page with file, position, code and fix', async () => {
    await workspace.replace('content/index.md', 'title: Learn at your own pace\n', 'title: Learn at your own pace\nsubtitle: Not in the schema\n');
    try {
      const res = await get(app.origin, '/');
      assert.equal(res.status, 500);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const html = await res.text();
      assert.match(html, /content\/index\.md:14:1/);
      assert.match(html, /COMPONENT_FIELD_UNKNOWN/);
      assert.match(html, /subtitle/);
      assert.match(html, /Fix: /);

      // The terminal receives the same diagnostic in §7.1 form.
      assert.ok(app.logs.some((line) => line.includes('content/index.md:14:1 error COMPONENT_FIELD_UNKNOWN hero subtitle')), app.logs.join('\n'));

      // Other pages keep working, and the overview lists the problem.
      assert.equal((await get(app.origin, '/questions')).status, 200);
      const overview = await (await get(app.origin, '/_dev/diagnostics')).text();
      assert.match(overview, /COMPONENT_FIELD_UNKNOWN/);

      const result = await check(workspace.cwd);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /^content\/index\.md:14:1 error COMPONENT_FIELD_UNKNOWN hero subtitle: .*\n {4}fix: /m);
    } finally {
      await workspace.replace('content/index.md', 'subtitle: Not in the schema\n', '');
    }
    assert.equal((await get(app.origin, '/')).status, 200);
  });

  test('diagnostic text is escaped on the HTML page', async () => {
    await workspace.replace('content/index.md', 'name: hero\n', 'name: hero\n"<img src=x onerror=alert(1)>": 1\n');
    try {
      const html = await (await get(app.origin, '/')).text();
      assert.doesNotMatch(html, /<img src=x/);
      assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    } finally {
      await workspace.replace('content/index.md', '"<img src=x onerror=alert(1)>": 1\n', '');
    }
  });

  test('a duplicate page ID is reported for both pages', async () => {
    await workspace.write('content/about.md', '---\nid: home\npath: /about\ntitle: About\n---\n\n# About\n');
    try {
      assert.equal((await get(app.origin, '/')).status, 500);
      assert.equal((await get(app.origin, '/about')).status, 500);
      assert.equal((await get(app.origin, '/questions')).status, 200);
      const result = await check(workspace.cwd);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /content\/about\.md:2:5 error CONTENT_ID_DUPLICATE/);
      assert.match(result.stdout, /content\/index\.md:2:5 error CONTENT_ID_DUPLICATE/);
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(workspace.file('content/about.md'));
    }
  });

  test('check validates the component descriptor', async () => {
    const original = await workspace.read('components/components.json');
    await workspace.write('components/components.json', JSON.stringify({ htmlContract: 2, components: { hero: { css: true, js: true } } }));
    try {
      const result = await check(workspace.cwd);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /components\/hero\/hero\.js:1:1 error CODE_ASSET_MISSING/);
      assert.match(result.stdout, /components\/components\.json:1:1 error CODE_SCHEMA_NOT_DECLARED accordion/);
    } finally {
      await workspace.write('components/components.json', original);
    }
  });
});
