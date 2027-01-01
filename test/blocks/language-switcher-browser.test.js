// The example of a language switcher (examples/languages) in a real browser, under the strict policy that the engine
// offers for live pages (`delivery.csp: strict`): the browser gives the block the data element of the head, though
// the policy allows no inline script but the import map, and the block points each link to the page in its language.
// Without JavaScript the links lead to the start pages. Both forms of address.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { livePageCsp } from '@foliwake/release-formats/page-csp';
import { startDevServer } from '../../dist/server/server.js';
import { launchBrowser, openPage } from '../helpers/browser.js';
import { FORMS, exampleSite } from './language-example.js';

/** Ends a server with the connections a browser still holds, so that no test waits for one of them. */
const closing = (server) => () =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

/** The answer of `upstream` to the request, with the strict policy of a live page. */
async function passOn(upstream, req, res) {
  const answer = await fetch(upstream + req.url);
  const type = answer.headers.get('content-type') ?? 'text/plain';
  res.writeHead(answer.status, { 'Content-Type': type, 'Content-Security-Policy': livePageCsp('/') });
  res.end(Buffer.from(await answer.arrayBuffer()));
}

/** `foliwake dev` of the example, and in front of it a server that sends every page with the strict policy. */
async function strictSite(t, form) {
  const site = await exampleSite(form);
  t.after(site.remove);
  const dev = await startDevServer({ cwd: site.cwd, port: 0, log: () => {} });
  t.after(closing(dev));
  const upstream = `http://127.0.0.1:${dev.address().port}`;
  // A request that is still under way when the test ends is dropped, not left open.
  const front = http.createServer((req, res) => passOn(upstream, req, res).catch(() => res.destroy()));
  await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
  t.after(closing(front));
  return `http://127.0.0.1:${front.address().port}`;
}

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(() => browser?.close());

/** The links of the switcher as the page has them: where each leads, its language, whether it is the present one. */
const LINKS = `[...document.querySelectorAll('[data-component="languages"] + ul a')].map((link) =>
  [link.textContent, link.getAttribute('href'), link.getAttribute('hreflang'), link.getAttribute('aria-current')])`;

/** The text of the element that names the list of the switcher for a screen reader. */
const NAME = `document.getElementById(
  document.querySelector('[data-component="languages"] + ul').getAttribute('aria-labelledby'))?.textContent`;

async function linksOn(t, url, options) {
  const { context, page, consoleMessages } = await openPage(browser, options);
  t.after(() => context.close());
  await page.addInitScript(() => {
    window.refused = [];
    document.addEventListener('securitypolicyviolation', (event) => window.refused.push(event.violatedDirective));
  });
  await page.goto(url);
  if (options?.javaScriptEnabled !== false) {
    await page.waitForSelector('[data-component="languages"][data-component-status="ready"]');
    assert.deepEqual(await page.evaluate('window.refused'), [], 'the policy refuses nothing of the page');
    assert.equal(await page.evaluate(NAME), 'Language', 'the list has a name for a screen reader');
  }
  // The browser also asks for /favicon.ico, which this site does not have: only what the policy refuses counts here.
  assert.deepEqual(
    consoleMessages.filter(({ text }) => /Content Security Policy|Refused to/.test(text)),
    [],
  );
  return page.evaluate(LINKS);
}

for (const [form, at] of Object.entries(FORMS)) {
  test(`${form}: under the strict policy each link leads to the page in its language`, async (t) => {
    const origin = await strictSite(t, form);
    assert.deepEqual(await linksOn(t, origin + at.prices.de), [
      ['English', at.prices.en, 'en', null],
      ['Deutsch', at.prices.de, 'de', 'page'],
    ]);
    assert.deepEqual(await linksOn(t, origin + at.en), [
      ['English', at.en, 'en', 'page'],
      ['Deutsch', at.de, 'de', null],
    ]);
    assert.deepEqual(
      await linksOn(t, origin + at.alone),
      [
        ['English', at.en, 'en', null],
        ['Deutsch', at.alone, 'de', 'page'],
      ],
      'a page in one language: its own link stays on it, the other leads to the start page',
    );
  });

  test(`${form}: without JavaScript the links lead to the start page of each language`, async (t) => {
    const origin = await strictSite(t, form);
    assert.deepEqual(await linksOn(t, origin + at.prices.de, { javaScriptEnabled: false }), [
      ['English', at.en, null, null],
      ['Deutsch', at.de, null, null],
    ]);
  });
}

test('the browser does not run the element, and a script written into it stays text', async (t) => {
  const { context, page } = await openPage(browser);
  t.after(() => context.close());
  const hostile = '[{"lang":"en","path":"/a\\u003c/script>\\u003cscript>window.ran = true\\u003c/script>"}]';
  const told = `<script type="application/json" data-foliwake="translations">${hostile}</script>`;
  // A script of the page itself, which the policy must refuse: so the policy is known to be at work here.
  const html = `<!doctype html><head>${told}<script>window.inline = true</script>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': livePageCsp('/') });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(closing(server));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const read = `JSON.parse(document.head.querySelector('script[data-foliwake="translations"]').textContent)`;
  const [fact] = await page.evaluate(read);
  assert.equal(fact.path, '/a</script><script>window.ran = true</script>');
  const seen = '[window.ran === undefined, window.inline === undefined, document.scripts.length]';
  assert.deepEqual(await page.evaluate(seen), [true, true, 2], 'neither script ran');
});
