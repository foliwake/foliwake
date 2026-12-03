// The template key of a page and the four page checks, with original positions.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { writeSiteConfig } from '../helpers/site-config.js';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';

const REGISTRY = {
  schema: 'foliwake-templates/1',
  templates: {
    lesson: { label: 'Lesson', paths: ['/lessons/**'], blocks: ['scene'], css: true, js: true },
    free: { label: 'Free', paths: ['/free/**'], css: false, js: false },
  },
};

const { pack: PACK } = parsePack(JSON.stringify({
  schema: 'foliwake-blocks/1',
  blocks: {
    scene: { fields: [{ name: 'text', type: 'text' }] },
    note: { fields: [{ name: 'text', type: 'text' }] },
  },
}));

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

function pageSource({ id = 'one', pagePath = '/lessons/one', template, extra = '', body = '# One\n' }) {
  const templateLine = template === undefined ? '' : `template: ${template}\n`;
  return `---\nid: ${id}\npath: ${pagePath}\ntitle: One\n${templateLine}${extra}---\n\n${body}`;
}

async function build(source, options = { templates: REGISTRY }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-template-pages-'));
  dirs.push(dir);
  await mkdir(path.join(dir, 'content'));
  await writeFile(path.join(dir, 'content/one.md'), source);
  return buildSite({ cwd: dir, siteBlocks: { pack: PACK }, ...options });
}

function brief(diagnostic) {
  return [diagnostic.code, diagnostic.severity, diagnostic.line, diagnostic.column];
}

describe('template checks at compile time', () => {
  test('a page naming a matching template is fine and records the name', async () => {
    const site = await build(pageSource({ template: 'lesson' }));
    assert.deepEqual(site.diagnostics, []);
    assert.equal(site.pages[0].template, 'lesson');
    assert.notEqual(site.pages[0].body, null);
  });

  test('a page without the key has no template field, so its result is unchanged', async () => {
    const site = await build(pageSource({ pagePath: '/about' }));
    assert.deepEqual(site.diagnostics, []);
    assert.equal(Object.hasOwn(site.pages[0], 'template'), false);
  });

  test('TEMPLATE_UNKNOWN points at the template value', async () => {
    const site = await build(pageSource({ template: 'ghost' }));
    assert.deepEqual(site.diagnostics.map(brief), [['TEMPLATE_UNKNOWN', 'error', 5, 11]]);
    assert.equal(site.pages[0].body, null);
  });

  test('TEMPLATE_UNKNOWN with no registry at all', async () => {
    const site = await build(pageSource({ template: 'lesson' }), { templates: null });
    assert.deepEqual(site.diagnostics.map(brief), [['TEMPLATE_UNKNOWN', 'error', 5, 11]]);
  });

  test('TEMPLATE_PATH points at the template value', async () => {
    const site = await build(pageSource({ pagePath: '/about', template: 'lesson' }));
    assert.deepEqual(site.diagnostics.map(brief), [['TEMPLATE_PATH', 'error', 5, 11]]);
  });

  test('a template key with no value means no template', async () => {
    const onMatchingPath = await build(pageSource({ template: '' }));
    assert.deepEqual(onMatchingPath.diagnostics, [], 'a template\'s paths never require one');
    const elsewhere = await build(pageSource({ pagePath: '/about', template: '' }));
    assert.deepEqual(elsewhere.diagnostics, []);
    assert.equal(Object.hasOwn(elsewhere.pages[0], 'template'), false);
  });

  test('a template value that is not text is a front matter type error', async () => {
    const site = await build(pageSource({ template: '12' }));
    assert.deepEqual(site.diagnostics.map((d) => d.code), ['CONTENT_FRONT_MATTER_FIELD_TYPE']);
    assert.equal(site.diagnostics.find((d) => d.code === 'CONTENT_FRONT_MATTER_FIELD_TYPE').field, 'template');
  });

  test('TEMPLATE_BLOCK points at each opening marker of a block outside the list', async () => {
    const body = '# One\n\n:::scene\n\nFine.\n\n:::\n\n:::note\n\nNot allowed.\n\n:::\n\n:::note\n\nAgain.\n\n:::\n';
    const source = pageSource({ template: 'lesson', extra: 'authoring: blocks-v2\n', body });
    const site = await build(source);
    assert.deepEqual(site.diagnostics.map(brief), [
      ['TEMPLATE_BLOCK', 'error', 17, 1],
      ['TEMPLATE_BLOCK', 'error', 23, 1],
    ]);
    assert.equal(site.diagnostics[0].component, 'note');
  });

  test('a template without a blocks list allows every site block', async () => {
    const body = '# One\n\n:::note\n\nFine.\n\n:::\n';
    const site = await build(pageSource({ pagePath: '/free/x', template: 'free', extra: 'authoring: blocks-v2\n', body }));
    assert.deepEqual(site.diagnostics, []);
  });

  test('a page that is not rendered still reports the path rules, not the block rule', async () => {
    const body = '# One\n\n:::note\n\nNot allowed.\n\n:::\n';
    const source = pageSource({ template: 'lesson', extra: 'authoring: blocks-v2\n', body });
    const unselected = await build(source, { templates: REGISTRY, renderPages: () => false });
    assert.deepEqual(unselected.diagnostics, []);
    const wrongPath = await build(pageSource({ pagePath: '/about', template: 'lesson' }), { templates: REGISTRY, renderPages: () => false });
    assert.deepEqual(wrongPath.diagnostics.map((d) => d.code), ['TEMPLATE_PATH']);
  });

  test('scans that have no code release to check against accept the key and do not check it', async () => {
    const site = await build(pageSource({ template: 'anything' }), {});
    assert.deepEqual(site.diagnostics, []);
    assert.equal(site.pages[0].template, 'anything');
  });
});

describe('foliwake check', () => {
  const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));

  async function check(cwd) {
    const run = promisify(execFile);
    const env = { ...process.env, NODE_NO_WARNINGS: '1' };
    const { file } = await writeSiteConfig(cwd);
    try {
      const { stdout } = await run(process.execPath, [CLI, 'page', 'check', '--config', file], { cwd, env });
      return { code: 0, stdout };
    } catch (error) {
      return { code: error.code, stdout: error.stdout };
    }
  }

  async function workspace(definition) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-template-check-'));
    dirs.push(dir);
    await mkdir(path.join(dir, 'content'));
    await mkdir(path.join(dir, 'components/plain'), { recursive: true });
    await mkdir(path.join(dir, 'templates/lesson'), { recursive: true });
    await writeFile(path.join(dir, 'components/plain/plain.css'), '/* */');
    await writeFile(path.join(dir, 'templates/lesson/lesson.json'), JSON.stringify(definition));
    await writeFile(path.join(dir, 'content/one.md'), pageSource({ template: 'lesson' }));
    return dir;
  }

  test('reports page rules with positions and invalid definitions, against the working directory', async () => {
    const fine = await check(await workspace({ label: 'L', paths: ['/lessons/**'] }));
    assert.equal(fine.code, 0, fine.stdout);
    const wrongPath = await check(await workspace({ label: 'L', paths: ['/other'] }));
    assert.equal(wrongPath.code, 1);
    assert.match(wrongPath.stdout, /content\/one\.md:5:11.*TEMPLATE_PATH/);
    const invalid = await check(await workspace({ label: 'L', paths: ['/other'], extra: 1 }));
    assert.equal(invalid.code, 1);
    assert.match(invalid.stdout, /templates\/lesson\/lesson\.json.*TEMPLATE_DEFINITION_INVALID|TEMPLATE_DEFINITION_INVALID.*templates\/lesson\/lesson\.json/);
  });
});
