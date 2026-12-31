// The example of a language switcher (examples/languages), which the guide "A site in several languages" shows: its
// pages and its block pass the checks, and `foliwake dev` sends each page with what the block needs, the ordinary
// links of the header and the other languages of the page, in both forms of address.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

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

const guideText = () => readFile(new URL('../../website/guide/languages.md', import.meta.url), 'utf8');

test('the guide shows the files of the example as they are', async () => {
  const guide = await guideText();
  for (const file of ['content/nav.md', 'components/languages/languages.js', 'site.yaml']) {
    const text = await readFile(new URL(`../../examples/languages/${file}`, import.meta.url), 'utf8');
    const shown = file === 'site.yaml' ? /^ {2}folders: .*$/m.exec(text)[0] : text.trim();
    assert.ok(guide.includes(shown), `${file} in the guide is not the file of the example`);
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
