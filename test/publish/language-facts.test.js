// The other languages of a page as data for the site's own code: one element in the head of a page that has
// counterparts, the same on the two deliveries, on a preview, on a branch host and under the strict policy; and a page
// without counterparts, or a site without `languages`, is sent as before.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { groupOf, previewGroupReads, readerFacts } from '@foliwake/release-formats/language-groups';
import { livePageCsp } from '@foliwake/release-formats/page-csp';
import { compileGlob } from '@foliwake/release-formats/query';
import { SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { parseTranslations, translationsScript, translationsText } from '@foliwake/release-formats/translations';
import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { shellRecord } from '../../dist/publish/page-shell.js';
import { codeFileKey } from '../../dist/publish/records.js';
import { renderPageShell } from '../../dist/server/html.js';
import { extractRemotePage } from '../../dist/server/remote-dev-page.js';
import { BOTH, ORIGIN, listen, nodeOrigin, workerOrigin } from './delivery-origins.js';
import { cleanupAll, live } from './helpers.js';
import { REVISION, losingStore, sitemapSite, storeCode } from './sitemap-site.js';

after(cleanupAll);

const OPEN = 'version: 1\nallow: ["/**"]\n';
const LANGUAGES = 'version: 1\nlanguages:\n  default: en\n  folders: { /: en, /de: de, /fr: fr }\n';
const code = (more = {}) => ({ [SITE_FILE]: LANGUAGES, 'access.yaml': OPEN, ...more });
const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};
const EN = { path: '/prices', more: 'lang: en\n' };
const DE = { path: '/de/prices', more: 'lang: de\n' };
const FR = { path: '/fr/prices', more: 'lang: fr\n' };
const [en, de, fr] = [EN, DE, FR].map(({ path: to, more }) => ({ lang: more.slice(6, 8), path: to }));

const TOLD = /<script type="application\/json" data-foliwake="translations">([^<]*)<\/script>/g;
/** What the page tells the site's code: the facts of its one element; null without it. */
function toldBy(html) {
  const found = [...html.matchAll(TOLD)];
  assert.ok(found.length <= 1, 'one element at most');
  return found.length === 0 ? null : JSON.parse(found[0][1]);
}
const toldOn = async ({ ask }, route, options) => toldBy((await ask(route, options)).text);
const linksIn = (html) => [...html.matchAll(/<link rel="alternate" hreflang="([^"]*)"/g)].map(([, tag]) => tag);

const { languages: SETTINGS } = parseSiteConfig(Buffer.from(LANGUAGES)).config;

/** The shell of the code release `base` as code preparation writes it for a site.yaml with the lines. */
async function shellWithLanguages(store, base) {
  const shell = JSON.parse((await store.get(codeFileKey(base, 'shell.json'))).body.toString('utf8'));
  return JSON.stringify({ ...shell, languages: SETTINGS });
}

/** A site with `languages` live and the page `/prices` in English and German. `more`: other files of its code. */
async function languageSite(t, more = {}) {
  const site = await sitemapSite(t);
  const shell = await shellWithLanguages(site.store, site.plain);
  committed(await site.release(code({ 'shell.json': shell, ...more })));
  await site.write('en', EN);
  await site.write('de', DE);
  committed(await site.publish('en', 'de'));
  return site;
}

test('the element holds the facts as JSON that no text in it can end', () => {
  const hostile = [{ lang: 'en', path: '/a</script><script>alert(1)</script><!--' }];
  const text = translationsText(hostile);
  assert.equal(text.includes('<'), false);
  assert.deepEqual(JSON.parse(text), hostile);
  assert.deepEqual(parseTranslations(text), hostile);
  assert.equal(translationsScript([]), '', 'no element for a page alone');
  assert.equal(
    translationsScript([en, de]),
    '\n<script type="application/json" data-foliwake="translations">' +
      '[{"lang":"en","path":"/prices"},{"lang":"de","path":"/de/prices"}]</script>',
  );
  for (const other of ['{', '{"lang":"en"}', '[{"lang":"en"}]', '[1]']) assert.deepEqual(parseTranslations(other), []);
});

test('foliwake dev --remote passes on what the remote page tells, in the local shell', () => {
  const body = '<body><main><h1>Preise</h1></main></body>';
  const remote = (head) => `<!doctype html><html lang="de"><head>${head}</head>${body}</html>`;
  const page = extractRemotePage(remote(translationsScript([de, en])));
  assert.deepEqual(page.translations, [de, en]);
  const local = renderPageShell({ page, htmlContract: 2, translations: page.translations });
  assert.deepEqual(toldBy(local), [de, en]);
  assert.deepEqual(extractRemotePage(remote('')).translations, []);
  assert.equal(toldBy(renderPageShell({ page, htmlContract: 2 })), null);
});

for (const [name, start] of BOTH) {
  test(`${name}: each language of a page is told of all of them, itself too, and a page alone of none`, async (t) => {
    const { store, write, publish } = await languageSite(t);
    const origin = await start(t, store);
    const forget = () => origin.cache?.entries.clear();
    for (const route of ['/prices', '/de/prices']) assert.deepEqual(await toldOn(origin, route), [de, en], route);
    assert.equal(await toldOn(origin, '/a'), null);
    const res = await origin.ask('/prices');
    const etag = res.headers.get('etag');
    const same = await origin.ask('/prices', { headers: { 'If-None-Match': etag } });
    assert.equal(same.status, 304);

    await write('fr', { ...FR, more: 'lang: fr\nrobots: noindex\n' });
    committed(await publish('fr'));
    forget();
    const hidden = await origin.ask('/prices', { headers: { 'If-None-Match': etag } });
    assert.equal(hidden.status, 200, 'a copy with the old facts is not confirmed, though the links are the same');
    assert.deepEqual(linksIn(hidden.text), ['de', 'en', 'x-default'], 'search engines are not sent to it');
    assert.deepEqual(toldBy(hidden.text), [de, en, fr], 'readers are');
    assert.deepEqual(await toldOn(origin, '/fr/prices'), [de, en, fr]);
  });
}

test('only pages that a stranger can open are told: rules, a restriction, a lost file, no token', async (t) => {
  const { store, release } = await languageSite(t);
  const worker = await workerOrigin(t, store, { verifyToken: async () => true });
  worker.deny.push(compileGlob('/de/**'));
  assert.equal(await toldOn(worker, '/prices'), null);
  worker.deny.length = 0;
  worker.cache.entries.clear();
  assert.deepEqual(await toldOn(worker, '/prices'), [de, en]);

  committed(await release(code({ 'access.yaml': `${OPEN}deny: ["/de/**"]\n` })));
  const node = await nodeOrigin(t, store);
  assert.equal(await toldOn(node, '/prices'), null);
  assert.equal(await toldOn(node, '/de/prices'), null, 'a closed page is told of none');
  worker.cache.entries.clear();
  assert.equal(await toldOn(worker, '/prices', { headers: { Authorization: 'Bearer any' } }), null);

  const { store: lost, gone } = losingStore(store);
  gone.add(`code/${(await live(store)).sr.code_release}/access.yaml`);
  const res = await (await nodeOrigin(t, lost)).ask('/prices');
  assert.deepEqual([res.status, toldBy(res.text)], [200, null]);
});

test('the facts need no live address, and code without the lines sends none', async (t) => {
  const { store, publisher, plain } = await languageSite(t);
  const nowhere = await (await nodeOrigin(t, store, { liveUrl: null })).ask('/prices');
  assert.deepEqual([toldBy(nowhere.text), linksIn(nowhere.text)], [[de, en], []]);
  const before = await (await nodeOrigin(t, store)).ask('/a');
  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  const origin = await nodeOrigin(t, store);
  assert.equal(await toldOn(origin, '/prices'), null);
  const alone = await origin.ask('/a', { headers: { 'If-None-Match': before.headers.get('etag') } });
  assert.equal(alone.status, 200, 'other code is another page');
});

test('a page alone has the same bytes with the lines as without them', async (t) => {
  const { store, publisher, plain, release } = await languageSite(t);
  const withLines = await (await nodeOrigin(t, store)).ask('/a');
  // The same code without `languages`: only the settings file differs, so the page may differ in its code base only.
  committed(await release({ [SITE_FILE]: 'version: 1\n', 'access.yaml': OPEN }));
  const without = await (await nodeOrigin(t, store)).ask('/a');
  const codeOf = async () => (await live(store)).sr.code_release;
  const plainText = (text, id) => text.replaceAll(id, 'CODE');
  const second = await codeOf();
  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  assert.notEqual(second, plain);
  assert.equal(plainText(without.text, second).includes('translations'), false);
  const first = /\/code\/([^/]+)\//.exec(withLines.text)[1];
  assert.equal(plainText(withLines.text, first), plainText(without.text, second));
});

test('the strict policy is sent with the element, and allows no script for it: there is none to allow', async (t) => {
  const strict = `${LANGUAGES}delivery:\n  csp: strict\n`;
  const { store } = await languageSite(t, { [SITE_FILE]: strict });
  const res = await (await nodeOrigin(t, store)).ask('/prices');
  const codeBase = `/code/${(await live(store)).sr.code_release}/`;
  assert.equal(res.headers.get('content-security-policy'), livePageCsp(codeBase));
  assert.deepEqual(toldBy(res.text), [de, en]);
  assert.equal(livePageCsp(codeBase).match(/'sha256-/g).length, 1, 'the import map alone is allowed by its hash');
});

test('a preview and a branch host tell of every page of the preview, closed ones too', async (t) => {
  const { ws, store, publisher, write } = await languageSite(t, { 'access.yaml': 'version: 1\n' });
  await write('new', { path: '/de/a', more: 'lang: de\n' });
  await write('a', { more: 'lang: en\n' });
  committed(await publisher.preview({ requestedBy: 'test' }));
  const preview = await listen(t, { store, channel: 'preview' });
  const told = await preview.ask('/prices');
  assert.deepEqual([toldBy(told.text), linksIn(told.text)], [[de, en], []], 'no links');
  const drafts = [
    { lang: 'de', path: '/de/a' },
    { lang: 'en', path: '/a' },
  ];
  assert.deepEqual(await toldOn(preview, '/a'), drafts, 'pages that are not live yet');
  assert.equal(await toldOn(preview, '/b'), null);
  assert.equal(await toldOn(await nodeOrigin(t, store), '/prices'), null, 'live: the rules close every page');

  const branchCode = await storeCode(store, (await live(store)).sr.code_release, { [SITE_FILE]: LANGUAGES });
  const dbPath = path.join(ws, '.foliwake-branches', 'branches.sqlite');
  const branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
  t.after(() => branches.close?.());
  const pick = { branch: 'feature/languages', codeRelease: branchCode, sourceRevision: REVISION, requestedBy: 'test' };
  committed(await branches.select(pick));
  const host = { headers: { Host: `${branchLabel('feature/languages')}.localhost` } };
  const onBranch = await preview.ask('/prices', host);
  assert.equal(onBranch.status, 200, onBranch.text.slice(0, 300));
  assert.deepEqual(toldBy(onBranch.text), [de, en]);
  assert.deepEqual(await toldOn(preview, '/a', host), drafts);
});

test('a header or footer page of a preview is no language of a page', () => {
  const { languages } = parseSiteConfig(Buffer.from(LANGUAGES)).config;
  const entry = (lang) => ({ metadata: { lang } });
  const entries = { '/prices': entry('en'), '/de/prices': entry('de'), '/fr/prices': entry('fr') };
  const groupWith = (fragments) => groupOf(languages, '/prices', previewGroupReads(entries, fragments));
  const told = (fragments) => readerFacts(groupWith(fragments), '/prices');
  assert.deepEqual(told(new Set()), [de, en, fr]);
  assert.deepEqual(told(new Set(['/fr/prices'])), [de, en]);
  assert.deepEqual(told(new Set(['/fr/prices', '/de/prices'])), []);
});

test('a preview goes by the shell of its code: no settings file is read, and a shell without the lines tells none', async (t) => {
  const { store, publisher, release } = await languageSite(t);
  committed(await publisher.preview({ requestedBy: 'test' }));
  const { store: lost, gone } = losingStore(store);
  gone.add(`code/${(await live(store)).sr.code_release}/${SITE_FILE}`);
  const res = await (await listen(t, { store: lost, channel: 'preview' })).ask('/prices');
  assert.deepEqual([res.status, toldBy(res.text)], [200, [de, en]]);

  // A code release whose shell has no such part, as every one from before has: its preview tells nothing.
  committed(await release(code()));
  committed(await publisher.preview({ requestedBy: 'test' }));
  assert.equal(await toldOn(await listen(t, { store, channel: 'preview' }), '/prices'), null);
  assert.deepEqual(await toldOn(await nodeOrigin(t, store), '/prices'), [de, en], 'live reads site.yaml as before');
});

test('code preparation writes the languages into the shell, and no shell without the lines changes', () => {
  assert.deepEqual(shellRecord(2, [], null, null, SETTINGS).languages, SETTINGS);
  assert.equal('languages' in shellRecord(2), false);
  assert.deepEqual(shellRecord(2, [], null, null, null), shellRecord(2));
});
