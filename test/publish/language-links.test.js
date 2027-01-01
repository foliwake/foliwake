// Pages that are one page in several languages, as they are delivered and published: a live page names its
// counterparts, mutually, only those a stranger can open now; an operation refreshes exactly the pages whose links
// change, also after a lost race and a rollback, and says which of its pages are left out.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { compileGlob } from '@foliwake/release-formats/query';
import { SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { withLeftOutLines, withLeftOutWarnings } from '../../dist/admin/language-lines.js';
import { operationResult, operationResultSchema } from '../../dist/core/operation-result.js';
import { scrubberFor } from '../../dist/core/scrub.js';
import { BOTH, ORIGIN, listen, nodeOrigin, workerOrigin } from './delivery-origins.js';
import { cleanupAll, live, makeWorkspace, open, writeContent } from './helpers.js';
import { leftOutAmong, leftOutLines, leftOutReport } from '@foliwake/release-formats/language-changes';
import { losingStore, page, sitemapSite } from './sitemap-site.js';

after(cleanupAll);

const ADVICE =
  'No page in another language links these pages. ' +
  'Write `lang` in the front matter, or in a path mapping rule of the source.';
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

const LINK = /<link rel="alternate" hreflang="([^"]*)" href="([^"]*)">/g;
/** The `hreflang` links of a page as its HTML has them: `tag address`, in their order. */
const linksIn = (html) => [...html.matchAll(LINK)].map(([, tag, href]) => `${tag} ${href}`);
const linksOf = async ({ ask }, route) => linksIn((await ask(route)).text);
const SET = [`de ${ORIGIN}/de/prices`, `en ${ORIGIN}/prices`, `x-default ${ORIGIN}/prices`];
const OWN = { en: [`en ${ORIGIN}/prices`], de: [`de ${ORIGIN}/de/prices`], fr: [`fr ${ORIGIN}/fr/prices`] };

/** A site with `languages` live, the page `/prices` in English and German, and what each commit refreshes. */
async function languageSite(t) {
  const scopes = [];
  const record = ({ invalidation }) => scopes.push({ urls: invalidation?.urls, all: invalidation?.all_html });
  const site = await sitemapSite(t, { hooks: { beforeCas: record } });
  committed(await site.release(code()));
  await site.write('en', EN);
  await site.write('de', DE);
  committed(await site.publish('en', 'de'));
  const refreshedBy = async (run) => {
    scopes.length = 0;
    const result = committed(await run());
    return { ...scopes.at(-1), message: result.message, leftOut: result.leftOutLanguages };
  };
  return { ...site, refreshedBy };
}

for (const [name, start] of BOTH) {
  test(`${name}: each language of a page names all of them, itself too, and a page alone only itself`, async (t) => {
    const { store } = await languageSite(t);
    const origin = await start(t, store);
    for (const route of ['/prices', '/de/prices']) assert.deepEqual(await linksOf(origin, route), SET, route);
    const res = await origin.ask('/prices');
    assert.match(res.text, new RegExp(`<link rel="canonical" href="${ORIGIN}/prices">`));
    const same = await origin.ask('/prices', { headers: { 'If-None-Match': res.headers.get('etag') } });
    assert.equal(same.status, 304);
    assert.deepEqual(await linksOf(origin, '/a'), [], 'a page without lang has no link, as before');
  });

  test(`${name}: a counterpart that goes, hides or comes changes the links and validators of the others`, async (t) => {
    const { store, write, publish, publisher } = await languageSite(t);
    const origin = await start(t, store);
    const forget = () => origin.cache?.entries.clear(); // what the purge of a publication does to a Worker's cache
    const etagOf = async (route) => (await origin.ask(route)).headers.get('etag');
    const [withTwo, german] = [await etagOf('/prices'), await etagOf('/de/prices')];

    await write('de', { ...DE, text: 'new text' });
    committed(await publish('de'));
    forget();
    assert.equal(await etagOf('/prices'), withTwo, 'new text of a counterpart changes nothing here');
    assert.notEqual(await etagOf('/de/prices'), german);

    await write('de', { ...DE, more: 'lang: de\nrobots: noindex\n' });
    committed(await publish('de'));
    forget();
    assert.deepEqual(await linksOf(origin, '/prices'), OWN.en, 'alone again: its own link');
    assert.deepEqual(await linksOf(origin, '/de/prices'), OWN.de);
    const stale = await origin.ask('/prices', { headers: { 'If-None-Match': withTwo } });
    assert.equal(stale.status, 200, 'a copy with the old links is not confirmed');

    await write('fr', FR);
    committed(await publish('fr'));
    forget();
    const two = [`en ${ORIGIN}/prices`, `fr ${ORIGIN}/fr/prices`, `x-default ${ORIGIN}/prices`];
    for (const route of ['/prices', '/fr/prices']) assert.deepEqual(await linksOf(origin, route), two, route);

    committed(await publisher.unpublish({ pages: ['en'], requestedBy: 'test' }));
    forget();
    assert.deepEqual(await linksOf(origin, '/fr/prices'), OWN.fr, 'no x-default without its page');
  });
}

test('an operation refreshes exactly the pages whose links change, and no other', async (t) => {
  const { store, write, publish, publisher, refreshedBy } = await languageSite(t);
  const first = (await live(store)).ref.site_release;
  const all = ['/de/prices', '/fr/prices', '/prices'];

  await write('de', { ...DE, text: 'new text' });
  assert.deepEqual((await refreshedBy(() => publish('de'))).urls, ['/de/prices'], 'new text');
  await write('fr', FR);
  assert.deepEqual((await refreshedBy(() => publish('fr'))).urls, all, 'a third language');
  await write('solo', { path: '/de/solo', more: 'lang: de\n' });
  assert.deepEqual((await refreshedBy(() => publish('solo'))).urls, ['/de/solo'], 'the first language of a page');
  await write('fr', { ...FR, more: 'lang: fr\nrobots: noindex\n' });
  assert.deepEqual((await refreshedBy(() => publish('fr'))).urls, all, 'one of three hides');
  const gone = await refreshedBy(() => publisher.unpublish({ pages: ['de'], requestedBy: 'test' }));
  assert.deepEqual(gone.urls, all);

  const back = await refreshedBy(() => publisher.rollback({ to: first, requestedBy: 'test' }));
  assert.deepEqual([back.urls, back.all], [['/de/prices', '/de/solo', '/fr/prices', '/prices'], false]);
  assert.deepEqual(await linksOf(await nodeOrigin(t, store), '/prices'), SET, 'the links of that version again');
});

test('a page that becomes a header takes all HTML along, whatever the groups say', async (t) => {
  const { write, publish, release, refreshedBy } = await languageSite(t);
  committed(await release(code({ [SITE_FILE]: `${LANGUAGES}chrome: { header: /nav }\n` })));
  await write('a', { more: 'header: /de/prices\n' });
  assert.equal((await refreshedBy(() => publish('a'))).all, true);
});

test('after a lost race the links are worked out again, against what is live by then', async (t) => {
  const race = { meanwhile: null };
  const scopes = [];
  const beforeCas = async ({ invalidation }) => {
    scopes.push(invalidation.urls);
    const run = race.meanwhile;
    race.meanwhile = null;
    if (run) await run();
  };
  const { store, write, publish, release } = await sitemapSite(t, { hooks: { beforeCas } });
  committed(await release(code()));
  const other = await makeWorkspace();
  const second = await open(other, store, { liveUrl: ORIGIN, dbPath: path.join(other, '.foliwake', 'other.sqlite') });
  t.after(() => second.close());
  await writeContent(other, 'en.md', page('en', EN));
  await write('de', DE);
  race.meanwhile = async () => committed(await second.publish({ pages: ['en'], requestedBy: 'test' }));
  scopes.length = 0;
  committed(await publish('de'));
  assert.deepEqual(scopes[0], ['/de/prices'], 'alone when it was prepared');
  assert.deepEqual(scopes.at(-1), ['/de/prices', '/prices'], 'two when it went live');
  assert.deepEqual(await linksOf(await nodeOrigin(t, store), '/prices'), SET);
});

test('only pages that a stranger can open now are named: rules, an emergency restriction, no token', async (t) => {
  const { store, release } = await languageSite(t);
  const node = await nodeOrigin(t, store);
  const worker = await workerOrigin(t, store, { verifyToken: async () => true });
  const bearer = { headers: { Authorization: 'Bearer any' } };
  worker.deny.push(compileGlob('/de/**'));
  assert.deepEqual(await linksOf(worker, '/prices'), OWN.en, 'at once for a page made now');
  assert.deepEqual(await linksOf(node, '/prices'), SET, 'another delivery has no such restriction');
  worker.deny.length = 0;
  worker.cache.entries.clear();
  assert.deepEqual(await linksOf(worker, '/prices'), SET);

  committed(await release(code({ 'access.yaml': `${OPEN}deny: ["/de/**"]\n` })));
  worker.cache.entries.clear();
  for (const origin of [node, worker]) assert.deepEqual(await linksOf(origin, '/prices'), OWN.en);
  const closed = await worker.ask('/de/prices', bearer);
  assert.deepEqual([closed.status, linksIn(closed.text)], [200, OWN.de], 'a closed page names itself only');
  assert.deepEqual(linksIn((await worker.ask('/prices', bearer)).text), OWN.en);

  committed(await release({ [SITE_FILE]: LANGUAGES }));
  worker.cache.entries.clear();
  assert.equal((await worker.ask('/prices')).status, 401, 'a Worker without access.yaml closes every page');
  assert.deepEqual(linksIn((await worker.ask('/prices', bearer)).text), OWN.en);
  assert.deepEqual(await linksOf(node, '/prices'), SET);
});

test('no live address, a preview and code without the lines: no links between languages', async (t) => {
  const { store, publisher, plain } = await languageSite(t);
  assert.deepEqual(await linksOf(await nodeOrigin(t, store, { liveUrl: null }), '/prices'), []);
  committed(await publisher.preview({ requestedBy: 'test' }));
  assert.deepEqual(await linksOf(await listen(t, { store, channel: 'preview' }), '/prices'), []);
  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  assert.deepEqual(await linksOf(await nodeOrigin(t, store), '/prices'), OWN.en);
});

const group = (place, tag, reason, paths, pages = paths.length) => ({
  where: 'folder',
  place,
  tag,
  reason,
  pages,
  paths,
});
const ODD = group('/de', 'de', 'no-lang', ['/de/odd']);
const WRONG = group('/fr', 'fr', 'other-lang', ['/fr/wrong']);
const PLAIN = group('/', 'en', 'no-lang', ['/a', '/b']);

test('a result names the left-out pages in fields: its own for a publication, all for new code', async (t) => {
  const { store, write, publish, release, publisher, plain, refreshedBy } = await languageSite(t);
  const withLines = (await live(store)).ref.site_release;
  await write('odd', { path: '/de/odd' });
  await write('wrong', { path: '/fr/wrong', more: 'lang: de\n' });
  const published = await refreshedBy(() => publish('odd', 'wrong'));
  assert.deepEqual(published.leftOut, { pages: 2, groups: [ODD, WRONG], omitted: 0 });
  assert.equal(published.message, undefined, 'no free text carries a path');
  await write('en', { ...EN, text: 'other text' });
  assert.equal((await refreshedBy(() => publish('en'))).leftOut, undefined, 'only of its own pages');

  const previewed = committed(await publisher.preview({ requestedBy: 'test' }));
  // The preview also has the pages of the working folder that were never published.
  const drafts = group('/', 'en', 'no-lang', ['/', '/a', '/b'], 5);
  assert.deepEqual(previewed.leftOutLanguages.groups, [drafts, ODD, WRONG], 'a preview: of all its pages');

  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  assert.equal(committed(await publisher.preview({ requestedBy: 'test' })).leftOutLanguages, undefined);
  const released = await refreshedBy(() => release(code()));
  assert.equal(released.all, true);
  assert.deepEqual(released.leftOut, { pages: 4, groups: [PLAIN, ODD, WRONG], omitted: 0 });

  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  const back = await refreshedBy(() => publisher.rollback({ to: withLines, requestedBy: 'test' }));
  assert.deepEqual(back.leftOut, { pages: 2, groups: [PLAIN], omitted: 0 }, 'a rollback that brings the lines: all');

  const lines = (await live(store)).sr.code_release;
  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  const codeBack = await refreshedBy(() => publisher.rollbackCode({ to: lines, requestedBy: 'test' }));
  assert.deepEqual(codeBack.leftOut?.groups, [PLAIN], 'and a rollback of the code alone');
});

test('the report lists twenty groups and counts the rest; as lines: five, the other pages, the advice once', () => {
  const tags = ['en', 'de', 'fr', 'it', 'es', 'pt', 'nl', 'pl'];
  const folders = Object.fromEntries(tags.map((tag, at) => [at === 0 ? '/' : `/${tag}`, tag]));
  const languagesOf = (lines) => parseSiteConfig(Buffer.from(`version: 1\nlanguages:\n  ${lines}\n`)).config.languages;
  const settings = languagesOf(`folders: ${JSON.stringify(folders)}`);
  const paths = tags.flatMap((tag, at) => [`${at === 0 ? '' : `/${tag}`}/a`, `${at === 0 ? '' : `/${tag}`}/b`]);
  const reads = { page: () => ({ lang: null, noindex: false }) };
  const report = leftOutReport(settings, leftOutAmong(settings, reads, paths));
  assert.deepEqual([report.pages, report.groups.length, report.omitted], [16, 8, 0]);
  assert.deepEqual(report.groups[1], group('/de', 'de', 'no-lang', ['/de/a', '/de/b']));
  const lines = leftOutLines(report);
  assert.equal(lines.length, 7, 'five folders, the rest, the advice');
  assert.equal(lines[0], '2 pages in / (/a, /b): no `lang`; write `lang: en`.');
  assert.deepEqual(lines.slice(5), ['And 6 more pages elsewhere.', ADVICE]);
  assert.equal(leftOutReport(settings, []), null);

  const many = Array.from({ length: 30 }, (_, n) => ({ ...leftOutAmong(settings, reads, ['/a'])[0], pages: n + 1 }));
  const long = leftOutReport(settings, many);
  assert.deepEqual([long.pages, long.groups.length, long.omitted], [465, 20, 10]);
  const ending = languagesOf('endings: { /en: en, /fr: fr }');
  const one = leftOutReport(ending, leftOutAmong(ending, reads, ['/a/fr']));
  assert.deepEqual(one.groups, [{ ...group('/fr', 'fr', 'no-lang', ['/a/fr']), where: 'ending' }]);
  assert.equal(leftOutLines(one)[0], '1 page that ends in /fr (/a/fr): no `lang`; write `lang: fr`.');
});

test('the fields reach a client with their paths, where free text would lose them; the dashboard gets lines', () => {
  const report = { pages: 2, groups: [ODD, WRONG], omitted: 0 };
  const scrub = scrubberFor({ codeRoot: '/srv/site', stateDir: '/srv/state', words: [] });
  assert.equal(scrub('1 page in /de (/de/odd)').includes('/de/odd'), false, 'what free text does to a path');
  const result = { operationId: 'op', kind: 'publish', state: 'done', leftOutLanguages: report };
  const answered = operationResult(result, { scrub, live: true });
  assert.deepEqual(answered.leftOutLanguages, report);
  assert.deepEqual(operationResultSchema.parse(answered).leftOutLanguages, report);
  assert.equal(
    operationResult({ ...result, leftOutLanguages: undefined }, { scrub, live: true }).leftOutLanguages,
    undefined,
  );

  const shown = withLeftOutLines({ result, warnings: ['before'] });
  assert.deepEqual(shown.warnings, [
    'before',
    '1 page in /de (/de/odd): no `lang`; write `lang: de`.',
    '1 page in /fr (/fr/wrong): its `lang` does not fit `lang: fr`.',
    ADVICE,
  ]);
  assert.deepEqual(withLeftOutWarnings({ ...answered, leftOutLanguages: undefined }).warnings, []);
  assert.equal(withLeftOutWarnings(answered).warnings.length, 3);
});

test('a Node delivery whose access.yaml is lost serves its pages, each with its own link only', async (t) => {
  const { store } = await languageSite(t);
  const { store: lost, gone } = losingStore(store);
  const { sr } = await live(store);
  gone.add(`code/${sr.code_release}/access.yaml`);
  const origin = await nodeOrigin(t, lost);
  const res = await origin.ask('/prices');
  assert.deepEqual([res.status, linksIn(res.text)], [200, OWN.en]);
  assert.equal((await origin.ask('/a')).status, 200);
  assert.match(origin.logged.join('\n'), /no links between languages: access\.yaml of .* is missing/);
});
