// The example of a language switcher (examples/languages), which the guide "A site in several languages" shows: its
// pages and its block pass the checks, and `foliwake dev` sends each page with what the block needs, the ordinary
// links of the header and the other languages of the page, in both forms of address.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSite } from '../../dist/content/index.js';
import { workingCode } from '../../dist/core/content/working-code.js';
import { startDevServer } from '../../dist/server/server.js';
import { mapDocument, parseMappings } from '../../dist/sources/mappings.js';
import { FORMS, exampleSite } from './language-example.js';

const TOLD = /<script type="application\/json" data-foliwake="translations">([^<]*)<\/script>/;
const toldBy = (html) => JSON.parse(TOLD.exec(html)?.[1] ?? 'null');

async function devSite(t, form) {
  const site = await exampleSite(form);
  t.after(site.remove);
  const server = await startDevServer({ cwd: site.cwd, port: 0, log: () => {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const page = async (route) => {
    const res = await fetch(origin + route);
    return { status: res.status, html: await res.text() };
  };
  return { site, page };
}

for (const [form, at] of Object.entries(FORMS)) {
  test(`${form}: the example passes the checks of a page and of a block`, async (t) => {
    const site = await exampleSite(form);
    t.after(site.remove);
    const { compile, siteCode } = await workingCode({ codeRoot: site.cwd, data: null }, null);
    assert.deepEqual(siteCode.issues, []);
    const { pages, diagnostics } = await buildSite({ cwd: site.cwd, ...compile });
    assert.deepEqual(
      diagnostics.filter(({ severity }) => severity === 'error'),
      [],
    );
    const own = pages.filter(({ lang }) => lang !== null).map(({ path }) => path);
    assert.deepEqual(own.sort(), [at.en, at.de, at.prices.en, at.prices.de, at.alone].sort());
  });

  test(`${form}: foliwake dev sends a page with the links of the header and its other languages`, async (t) => {
    const { page } = await devSite(t, form);
    const both = [
      { lang: 'de', path: at.prices.de },
      { lang: 'en', path: at.prices.en },
    ];
    for (const route of [at.prices.en, at.prices.de]) {
      const { status, html } = await page(route);
      assert.equal(status, 200, route);
      assert.deepEqual(toldBy(html), both, route);
      assert.match(html, /<header>[^]*<div data-component="languages"[^]*<\/header>/);
      assert.ok(html.includes(`<li><a href="${at.en}">English</a> <code>en</code></li>`), 'a link without script');
      assert.ok(html.includes(`<li><a href="${at.de}">Deutsch</a> <code>de</code></li>`));
    }
    assert.deepEqual(toldBy((await page(at.en)).html), [
      { lang: 'de', path: at.de },
      { lang: 'en', path: at.en },
    ]);
    assert.equal(toldBy((await page(at.alone)).html), null, 'a page in one language has no such element');
    assert.equal(toldBy((await page('/nav')).html), null, 'the header page is no page of its own');
  });
}

test('foliwake dev warns of a page that is left out, on the page and with what to write', async (t) => {
  const site = await exampleSite('folders');
  t.after(site.remove);
  const logs = [];
  const server = await startDevServer({ cwd: site.cwd, port: 0, log: (text) => logs.push(text) });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${origin}/de/prices`)).status, 200);
  // The page /blocks comes with the created site and has no `lang`; no page of the example is left out.
  const first = logs.join('\n').match(/^.*CONTENT_LANGUAGE_LEFT_OUT/gm);
  assert.deepEqual(first, ['content/blocks.md:1:1 warning CONTENT_LANGUAGE_LEFT_OUT']);

  const page = (more) => `---\nid: de-b\npath: /de/b\ntitle: B\n${more}---\n\n# B\n`;
  await site.write('content/de/b.md', page(''));
  assert.equal((await fetch(`${origin}/de/b`)).status, 200, 'a warning, the page is shown');
  const told = logs.join('\n');
  assert.match(told, /content\/de\/b\.md:1:1 warning CONTENT_LANGUAGE_LEFT_OUT/);
  assert.match(told, /The page \/de\/b is in \/de and has no `lang`: no page in another language names it\./);
  assert.match(told, /Write `lang: de` in its front matter/);
  await site.write('content/de/b.md', page('lang: en\n'));
  await fetch(`${origin}/de/b`);
  assert.match(logs.join('\n'), /The page \/de\/b is in \/de and has a `lang` of another language/);
});

const guideText = () => readFile(new URL('../../website/guide/languages.md', import.meta.url), 'utf8');

/** The files of the example that the guide does not print, and why. */
const NOT_SHOWN = {
  'README.md': 'says what the example is',
  'components/languages/languages.example.md': 'for the block catalogue; the block works without it',
  'content/index.md': 'a page like any other, with `lang`',
  'content/prices.md': 'a page like any other, with `lang`',
  'content/de/index.md': 'a page like any other, with `lang`',
  'content/de/prices.md': 'a page like any other, with `lang`',
  'content/de/contact.md': 'a page like any other, with `lang`',
};

test('the guide shows every file of the block, of the header page and of the settings as it is', async () => {
  const guide = await guideText();
  const example = new URL('../../examples/languages/', import.meta.url);
  const files = (await readdir(example, { recursive: true, withFileTypes: true })).filter((each) => each.isFile());
  const names = files.map((each) => path.relative(fileURLToPath(example), path.join(each.parentPath, each.name)));
  const shown = names.filter((name) => !Object.hasOwn(NOT_SHOWN, name.split(path.sep).join('/')));
  assert.equal(shown.length, 5, `site.yaml, the header page and the three files of the block: ${shown}`);
  for (const file of shown) {
    const text = await readFile(new URL(file, example), 'utf8');
    assert.ok(guide.includes(text.trim()), `${file} in the guide is not the file of the example`);
  }
});

test('the mapping rules of the guide write `lang` for a whole folder', async () => {
  const rules = JSON.parse(`{${/"mappings": \[[^]*?\n\]/.exec(await guideText())[0]}}`).mappings;
  const parsed = parseMappings(rules);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.problems));
  const langOf = (file) => mapDocument(parsed.rules, file, 'docs').values.lang;
  const files = ['de/index.md', 'de/shop/prices.md', 'index.md', 'shop/prices.md'];
  assert.deepEqual(files.map(langOf), ['de', 'de', 'en', 'en']);
});
