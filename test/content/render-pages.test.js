// buildSite `renderPages` option (selective rendering for publication).
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { build, fixtureCwd, page } from './helpers.js';

const temps = [];
after(async () => {
  for (const dir of temps) await rm(dir, { recursive: true, force: true });
});

async function tempSite() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-render-pages-'));
  temps.push(dir);
  await cp(path.join(fixtureCwd('site'), 'content'), path.join(dir, 'content'), { recursive: true });
  return dir;
}

test('without renderPages every page is rendered (unchanged default)', async () => {
  const a = await build('site');
  const b = await build('site', { renderPages: () => true });
  assert.deepEqual(b, a);
});

test('unselected pages: body null, no media lookups, but rendered pages are identical', async () => {
  const calls = [];
  const seen = [];
  const all = await build('site');
  const only = await build('site', {
    renderPages: (meta) => {
      seen.push(meta);
      return meta.id === 'questions';
    },
    media: {
      async describe(source) {
        calls.push(source);
        return { ok: true, width: 1, height: 1, src: `/media/${source}`, srcset: [{ width: 1, url: `/media/${source}` }] };
      },
    },
  });
  assert.deepEqual(
    seen.map((m) => m.source).sort(),
    ['help.md', 'index.md', 'questions.md'],
    'called once per page with {id, source}',
  );
  assert.ok(seen.every((m) => typeof m.id === 'string'));
  assert.deepEqual(calls, [], 'home image (road.jpg) is never resolved');
  assert.deepEqual(page(only, 'questions.md'), page(all, 'questions.md'));
  assert.ok(page(all, 'index.md').media.length > 0, 'home has media when rendered');
  const home = page(only, 'index.md');
  assert.equal(home.body, null);
  assert.deepEqual(home.media, []);
  assert.deepEqual(home.components, []);
  assert.equal(home.path, '/', 'front matter still parsed');
  assert.equal(home.title, page(all, 'index.md').title);
});

test('unselected pages still count for duplicate ids/paths and link targets; their own body errors are skipped', async () => {
  const cwd = await tempSite();
  // help: broken image and a heading error, but unselected → not reported.
  await writeFile(
    path.join(cwd, 'content/help.md'),
    '---\nid: help\npath: /help\ntitle: Help\n---\n\n## No h1\n\n![x](./missing.jpg)\n\n[q](/nowhere)\n',
  );
  // dup: same id as questions → duplicate reported on both, even though dup is unselected.
  await writeFile(path.join(cwd, 'content/dup.md'), '---\nid: questions\npath: /dup\ntitle: Dup\n---\n\n# Dup\n');
  // linker (selected) links to /help, which exists only as an unselected page.
  await writeFile(path.join(cwd, 'content/linker.md'), '---\nid: linker\npath: /linker\ntitle: Linker\n---\n\n# Linker\n\n[help](/help) and [no](/missing-page)\n');

  const site = await buildSite({ cwd, renderPages: ({ id }) => id === 'linker' || id === 'questions' });
  const help = page(site, 'help.md');
  assert.deepEqual(help.diagnostics, [], 'no body/image/link diagnostics for an unselected page');
  assert.equal(help.body, null);

  const linker = page(site, 'linker.md');
  assert.deepEqual(
    linker.diagnostics.map((d) => [d.code, d.message.includes('/missing-page')]),
    [['CONTENT_LINK_UNKNOWN_PATH', true]],
    '/help is a known target; /missing-page is not',
  );
  assert.ok(linker.body);

  const dupCodes = (source) => page(site, source).diagnostics.map((d) => d.code);
  assert.ok(dupCodes('questions.md').includes('CONTENT_ID_DUPLICATE'));
  assert.ok(dupCodes('dup.md').includes('CONTENT_ID_DUPLICATE'));
  assert.equal(page(site, 'questions.md').body, null, 'duplicate id is an error → no body');
});

test('renderPages must be a function', async () => {
  await assert.rejects(build('site', { renderPages: ['questions'] }), TypeError);
});
