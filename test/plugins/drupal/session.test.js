// The drupal connector session against the in-memory JSON:API emulator:
// discovery (languages, missing translations, list pages, pagination),
// page and media reads, change detection through dependencies (DR-11),
// page/media consistency, link rewriting, error mapping, credentials.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { FakeDrupal, PNG, ROAD, makeOp, ok, engineValidate, open, readMedia, readPage, scanAll, smallSite, text } from './helpers.js';

const pageOf = async (session, op, handle, items, nativeId, pageId = 'page-1') => readPage(session, op, handle, items.find((i) => i.nativeId === nativeId), pageId);

describe('discovery', () => {
  test('articles per language, no page for a missing translation, one list page per language with articles', async () => {
    const { drupal, first, second } = smallSite();
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    assert.equal(handle.consistency, 'observed-current');
    assert.equal(handle.revision, null);
    assert.equal(handle.binding, 'http://drupal.test#node--article');
    assert.deepEqual(items.map((i) => i.nativeId), [`${first}:en`, `${second}:en`, `${first}:es`, 'list:en', 'list:es']);
    assert.ok(items.every((i) => typeof i.revision === 'string' && i.revision.length > 0));
    assert.match(items[0].revision, /^n\d+\.\d+-m\d+\.\d+-f\d+\.\d+\.\d+$/, 'node, media and file in the revision');
    assert.match(items[1].revision, /^n\d+\.\d+-noimage$/);
    assert.match(items[3].revision, /^list\.2\.[0-9a-f]{16}$/);
  });

  test('pagination: more than 50 articles are listed in several batches without duplicates', async () => {
    const drupal = new FakeDrupal({ languages: [{ langcode: 'en', prefix: 'en' }] });
    for (let i = 0; i < 120; i += 1) drupal.addArticle({ translations: { en: { title: `A ${i}`, alias: `/articles/a-${i}`, body: `<p>${i}</p>` } } });
    const { session, op } = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }] });
    const { items, batches } = await scanAll(session, op);
    assert.equal(batches, 3);
    assert.equal(items.length, 121);
    assert.equal(new Set(items.map((i) => i.nativeId)).size, 121);
    assert.deepEqual(drupal.requests.filter((r) => r.path === '/en/jsonapi/node/article').length, 3);
  });

  test('scope items: only the requested native ids', async () => {
    const { drupal, first } = smallSite();
    const { session, op } = await open(drupal);
    const { items } = await scanAll(session, op, { kind: 'items', nativeIds: [`${first}:es`, 'list:en'] });
    assert.deepEqual(items.map((i) => i.nativeId), [`${first}:es`, 'list:en']);
  });

  test('list: false generates no list pages; an empty language has none either', async () => {
    const { drupal } = smallSite();
    const a = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }, { langcode: 'es' }], list: false });
    assert.ok(!(await scanAll(a.session, a.op)).items.some((i) => i.nativeId.startsWith('list:')));
    const empty = new FakeDrupal();
    const b = await open(empty);
    const scanned = await scanAll(b.session, b.op);
    assert.deepEqual(scanned.items, [], 'a reachable site without articles is an empty discovery');
  });
});

describe('pages', () => {
  test('article: front matter, title heading, lead image, converted body, rewritten link, locations', async () => {
    const { drupal, first, second } = smallSite();
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${first}:en`, 'grow-herbs-0123456789ab');
    assert.equal(page.kind, 'ready');
    assert.equal(page.revision, items[0].revision);
    assert.equal(page.document, `en/node-${drupal.nodes.get(first).nid}.md`);
    const fileId = [...drupal.files.keys()][0];
    assert.equal(
      text(page.markdown),
      `---\nid: grow-herbs-0123456789ab\npath: /articles/grow-herbs\ntitle: "Grow herbs"\ndescription: "Herbs are easy to grow."\nlang: en\n---\n\n# Grow herbs\n\n![A road](<../media/${fileId}.jpg>)\n\nHerbs are **easy** to grow.\n\n## Basil\n\nBasil likes sun.\n`,
    );
    assert.deepEqual(page.media.map((m) => m.name), [`../media/${fileId}.jpg`]);
    assert.equal(page.locations.kind, 'ranges');
    const body = page.locations.ranges.find((r) => r.origin.field === 'field_body');
    assert.deepEqual(body.origin, { kind: 'element', document: `node/${drupal.nodes.get(first).nid} (en)`, tab: null, element: '<p> at body line 1, column 1', field: 'field_body' });
    const generated = await engineValidate.validatePageResult(page, { nativeId: `${first}:en`, pageId: 'grow-herbs-0123456789ab' });
    assert.equal(generated.ok, true);

    const linking = await pageOf(session, op, handle, items, `${second}:en`);
    assert.match(text(linking.markdown), /See \[the herbs\]\(<\/articles\/grow-herbs>\)\./);
    assert.deepEqual(linking.media, []);
  });

  test('Spanish: language prefix on the path, Spanish alt text and file', async () => {
    const { drupal, first, fileEs } = smallSite();
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${first}:es`);
    assert.match(text(page.markdown), /^path: \/es\/articles\/cultiva-hierbas$/m);
    assert.match(text(page.markdown), /^lang: es$/m);
    assert.match(text(page.markdown), new RegExp(`!\\[Una carretera\\]\\(<\\.\\./media/${fileEs}\\.jpg>\\)`));
    assert.equal(page.document, `es/node-${drupal.nodes.get(first).nid}.md`);
  });

  test('list page: newest first, links, images and summaries; only that language', async () => {
    const { drupal, fileEn } = smallSite();
    const { session, op } = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en', listTitle: 'All articles' }, { langcode: 'es', listTitle: 'Artículos' }] });
    const { handle, items } = await scanAll(session, op);
    const en = await pageOf(session, op, handle, items, 'list:en');
    assert.equal(en.revision, items.find((i) => i.nativeId === 'list:en').revision);
    assert.equal(en.document, 'en/list.md');
    assert.equal(
      text(en.markdown),
      `---\nid: page-1\npath: /articles\ntitle: "All articles"\nlang: en\n---\n\n# All articles\n\n## [Carrots](</articles/carrots>)\n\nSee the herbs.\n\n## [Grow herbs](</articles/grow-herbs>)\n\n![A road](<../media/${fileEn}.jpg>)\n\nHerbs are easy to grow.\n`,
    );
    const es = await pageOf(session, op, handle, items, 'list:es');
    assert.match(text(es.markdown), /^path: \/es\/articles$/m);
    assert.match(text(es.markdown), /^# Artículos$/m);
    assert.doesNotMatch(text(es.markdown), /Carrots/, 'no fallback copy of an untranslated article');
  });

  test('readMedia: the original bytes with their type; the list page shares the article image handle', async () => {
    const { drupal, first } = smallSite();
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${first}:en`);
    const media = await readMedia(session, op, handle, `${first}:en`, page.media[0].handle);
    assert.equal(media.kind, 'ready');
    assert.deepEqual(Buffer.from(media.bytes), ROAD);
    assert.equal(media.mediaType, 'image/jpeg');
    const list = await pageOf(session, op, handle, items, 'list:en');
    assert.ok(list.media.some((m) => m.handle === page.media[0].handle && m.name === page.media[0].name));
  });

  test('embedded media and uploaded images in the body are media references', async () => {
    const drupal = new FakeDrupal();
    const file = drupal.addFile({ filename: 'chart.png', mime: 'image/png', bytes: PNG });
    const media = drupal.addMedia({ en: { file, alt: 'Chart' } });
    const upload = drupal.addFile({ filename: 'inline.png', mime: 'image/png', bytes: PNG });
    const id = drupal.addArticle({ translations: { en: { title: 'Charts', alias: '/articles/charts', body: `<p>Look:</p><drupal-media data-entity-type="media" data-entity-uuid="${media}"></drupal-media><p><img data-entity-type="file" data-entity-uuid="${upload}" src="/x.png" alt="Inline"></p>` } } });
    const { session, op } = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }] });
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${id}:en`);
    assert.equal(page.kind, 'ready', JSON.stringify(page));
    assert.match(text(page.markdown), new RegExp(`Look:\\n\\n!\\[Chart\\]\\(<\\.\\./media/${file}\\.png>\\)\\n\\n!\\[Inline\\]\\(<\\.\\./media/${upload}\\.png>\\)\\n$`));
    assert.deepEqual(page.media.map((m) => m.name).sort(), [`../media/${file}.png`, `../media/${upload}.png`].sort());
    for (const ref of page.media) assert.equal((await readMedia(session, op, handle, `${id}:en`, ref.handle)).kind, 'ready');
  });
});

describe('change detection and consistency (DR-11)', () => {
  test('a media-only change (alt text, then a new file) changes the article and list revisions; the node is unchanged', async () => {
    const { drupal, first, media } = smallSite();
    const scan = async () => {
      const { session, op } = await open(drupal);
      return Object.fromEntries((await scanAll(session, op)).items.map((i) => [i.nativeId, i.revision]));
    };
    const before = await scan();
    const vid = drupal.nodes.get(first).vid;
    drupal.editMedia(media, 'en', { alt: 'A long road' });
    const afterAlt = await scan();
    assert.equal(drupal.nodes.get(first).vid, vid, 'the node itself did not change');
    assert.notEqual(afterAlt[`${first}:en`], before[`${first}:en`]);
    assert.notEqual(afterAlt['list:en'], before['list:en']);
    // Media revisions are shared by translations: the es item's revision may change too (a signal, not a guarantee; the engine compares content).
    const replacement = drupal.addFile({ filename: 'new.png', mime: 'image/png', bytes: PNG });
    drupal.editMedia(media, 'en', { file: replacement });
    const afterFile = await scan();
    assert.notEqual(afterFile[`${first}:en`], afterAlt[`${first}:en`]);
  });

  test('list membership: a new article, an unpublished one and a title change all change the list revision', async () => {
    const { drupal, second } = smallSite();
    const listRevision = async () => {
      const { session, op } = await open(drupal);
      return (await scanAll(session, op)).items.find((i) => i.nativeId === 'list:en')?.revision;
    };
    const r1 = await listRevision();
    const added = drupal.addArticle({ translations: { en: { title: 'New', alias: '/articles/new', body: '<p>n</p>' } } });
    const r2 = await listRevision();
    drupal.editArticle(added, 'en', { status: false });
    const r3 = await listRevision();
    drupal.editArticle(second, 'en', { title: 'Carrots!' });
    const r4 = await listRevision();
    assert.equal(new Set([r1, r2, r4]).size, 3);
    assert.equal(r3, r1, 'unpublishing the new article restores the earlier membership');
    assert.equal(r1.split('.')[1], '2');
    assert.equal(r2.split('.')[1], '3');
  });

  test('readMedia refuses media that changed after the page was read (SOURCE_CHANGED, retryable): never another picture', async () => {
    for (const change of ['media', 'file', 'media-removed']) {
      const { drupal, first, media, fileEn } = smallSite();
      const { session, op } = await open(drupal);
      const { handle, items } = await scanAll(session, op);
      const page = await pageOf(session, op, handle, items, `${first}:en`);
      if (change === 'media') drupal.editMedia(media, 'en', { file: drupal.addFile({ filename: 'other.png', mime: 'image/png', bytes: PNG }) });
      if (change === 'file') drupal.editFile(fileEn, { bytes: PNG });
      if (change === 'media-removed') drupal.media.delete(media);
      const result = ok(engineValidate.validateMediaResult(await session.readMedia({ scanId: handle.scanId, nativeId: `${first}:en`, handle: page.media[0].handle }, op())), change);
      assert.equal(result.kind, 'error', change);
      assert.equal(result.diagnostic.code, 'SOURCE_CHANGED', change);
      assert.equal(result.retryable, true);
      assert.equal(result.diagnostic.nativeId, `${first}:en`);
    }
  });

  test('a page read after an edit carries the new revision (the engine then rejects the job with SOURCE_CHANGED)', async () => {
    const { drupal, first } = smallSite();
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    drupal.editArticle(first, 'en', { body: '<p>Edited.</p>' });
    const page = await pageOf(session, op, handle, items, `${first}:en`);
    assert.notEqual(page.revision, items[0].revision);
  });

  test('a node that changes while its embedded media are read fails with SOURCE_CHANGED (retryable)', async () => {
    const drupal = new FakeDrupal({ languages: [{ langcode: 'en', prefix: 'en' }] });
    const file = drupal.addFile({ filename: 'a.png', mime: 'image/png', bytes: PNG });
    const media = drupal.addMedia({ en: { file, alt: 'A' } });
    const id = drupal.addArticle({ translations: { en: { title: 'T', alias: '/articles/t', body: `<drupal-media data-entity-type="media" data-entity-uuid="${media}"></drupal-media>` } } });
    const { session, op } = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }] });
    const { handle, items } = await scanAll(session, op);
    drupal.fault = (url) => {
      if (url.pathname.includes('/media/image/')) {
        drupal.fault = null;
        drupal.editArticle(id, 'en', { title: 'T2' });
      }
      return null;
    };
    const page = await pageOf(session, op, handle, items, `${id}:en`);
    assert.equal(page.kind, 'error');
    assert.equal(page.diagnostic.code, 'SOURCE_CHANGED');
    assert.equal(page.retryable, true);
  });

  test('missing: deleted, unpublished or untranslated at read time', async () => {
    const { drupal, first, second } = smallSite();
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    drupal.nodes.delete(second);
    delete drupal.nodes.get(first).translations.es;
    const gone = await pageOf(session, op, handle, items, `${second}:en`);
    assert.equal(gone.kind, 'missing');
    assert.equal(gone.diagnostic.code, 'SOURCE_ITEM_MISSING');
    const untranslated = await pageOf(session, op, handle, items, `${first}:es`);
    assert.equal(untranslated.kind, 'missing');
    assert.match(untranslated.diagnostic.message, /no longer published in es/);
  });
});

describe('page errors name the element and the reason (DR-9)', () => {
  const site = (body, extra = {}) => {
    const drupal = new FakeDrupal({ languages: [{ langcode: 'en', prefix: 'en' }] });
    const target = drupal.addArticle({ translations: { en: { title: 'Target', alias: '/articles/target', body: '<p>t</p>' } } });
    const id = drupal.addArticle({ translations: { en: { title: 'Page', alias: '/articles/page', body, ...extra } } });
    return { drupal, id, target };
  };
  const read = async ({ drupal, id }) => {
    const { session, op } = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }] });
    const { handle, items } = await scanAll(session, op);
    return pageOf(session, op, handle, items, `${id}:en`);
  };

  test('unsupported element: error result, not retryable, origin in field_body', async () => {
    const page = await read(site('<p>ok</p>\n<table><tr><td>x</td></tr></table>'));
    assert.equal(page.kind, 'error');
    assert.equal(page.retryable, false);
    assert.equal(page.diagnostic.code, 'DRUPAL_HTML_UNSUPPORTED');
    assert.match(page.diagnostic.message, /^<table> is not supported: tables have no Foliwake Markdown form \(body line 2, column 1\)/);
    assert.equal(page.diagnostic.origin.field, 'field_body');
    assert.match(page.diagnostic.origin.element, /<table> at body line 2, column 1/);
    assert.ok(page.diagnostic.fix);
  });

  test('several problems: the first in full, the others counted and named', async () => {
    const page = await read(site('<table></table><p style="x">a</p><iframe></iframe>'));
    assert.equal(page.kind, 'error');
    // iframe is refused by the reader before conversion (never parsed as content).
    assert.equal(page.diagnostic.code, 'DRUPAL_HTML_MALFORMED');
    const page2 = await read(site('<table></table><p style="x">a</p><h6>z</h6>'));
    assert.match(page2.diagnostic.message, /; 2 more: <p>, <h6>$/);
  });

  test('other text format, invalid alias, link outside the source', async () => {
    const format = await read(site('<p>x</p>', { format: 'full_html' }));
    assert.equal(format.diagnostic.code, 'DRUPAL_FORMAT_UNSUPPORTED');
    const alias = await read(site('<p>x</p>', { alias: '/Articles/Über uns' }));
    assert.equal(alias.diagnostic.code, 'DRUPAL_PATH_INVALID');
    assert.match(alias.diagnostic.fix, /\/articles\/uber-uns/);
    const link = await read(site('<p><a href="/recipes/soup">soup</a></p>'));
    assert.equal(link.diagnostic.code, 'DRUPAL_LINK_UNRESOLVED');
    assert.match(link.diagnostic.message, /\/recipes\/soup points to Drupal content that is not a published en article/);
  });

  test('links: aliases (with and without prefix), absolute site URLs, entity links and the list are rewritten; external links are kept', async () => {
    const drupal = new FakeDrupal();
    const target = drupal.addArticle({ translations: { en: { title: 'Target', alias: '/articles/target', body: '<p>t</p>' }, es: { title: 'Objetivo', alias: '/articles/objetivo', body: '<p>o</p>' } } });
    const nid = drupal.nodes.get(target).nid;
    const body = [
      `<a href="/node/${nid}">a</a>`,
      `<a href="/es/node/${nid}#part">b</a>`,
      '<a href="/articles/target">c</a>',
      '<a href="/es/articles/objetivo">d</a>',
      '<a href="http://drupal.test/en/articles/target">e</a>',
      `<a href="/en/node/${nid}" data-entity-type="node" data-entity-uuid="${target}">f</a>`,
      '<a href="/articles">g</a>',
      '<a href="/es/articles">h</a>',
      '<a href="https://example.org/x?y=1">i</a>',
    ].join(' ');
    const id = drupal.addArticle({ translations: { en: { title: 'Links', alias: '/articles/links', body: `<p>${body}</p>` } } });
    const { session, op } = await open(drupal);
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${id}:en`);
    assert.equal(page.kind, 'ready', JSON.stringify(page));
    const links = [...text(page.markdown).matchAll(/\]\(<([^>]*)>\)/g)].map((m) => m[1]);
    assert.deepEqual(links, ['/articles/target', '/es/articles/objetivo#part', '/articles/target', '/es/articles/objetivo', '/articles/target', '/articles/target', '/articles', '/es/articles', 'https://example.org/x?y=1']);
  });
});

describe('HTTP answers map to documented codes; requests only through op.fetch', () => {
  const answer = (status, headers = {}) => new Response(JSON.stringify({ errors: [] }), { status, headers: { 'content-type': 'application/vnd.api+json', ...headers } });

  test('429 / 503+Retry-After → SOURCE_RATE_LIMITED with retryAfterMs; 5xx → retryable SOURCE_UNAVAILABLE; 401/403', async () => {
    const cases = [
      [answer(429, { 'retry-after': '7' }), 'SOURCE_RATE_LIMITED', 7000, true],
      [answer(429), 'SOURCE_RATE_LIMITED', 60000, true],
      [answer(429, { 'retry-after': '172800' }), 'SOURCE_RATE_LIMITED', 172_800_000, true],
      [answer(429, { 'retry-after': '-5' }), 'SOURCE_RATE_LIMITED', 60000, true],
      [answer(429, { 'retry-after': '1.5' }), 'SOURCE_RATE_LIMITED', 60000, true],
      [answer(503, { 'retry-after': 'soon' }), 'SOURCE_UNAVAILABLE', null, true],
      [answer(503, { 'retry-after': '3' }), 'SOURCE_RATE_LIMITED', 3000, true],
      [answer(503), 'SOURCE_UNAVAILABLE', null, true],
      [answer(500), 'SOURCE_UNAVAILABLE', null, true],
      [answer(401), 'SOURCE_UNAUTHORIZED', null, false],
      [answer(403), 'SOURCE_FORBIDDEN', null, false],
      [answer(302, { location: '/elsewhere' }), 'SOURCE_UNAVAILABLE', null, false],
    ];
    for (const [response, code, after, retryable] of cases) {
      const { drupal, first } = smallSite();
      const { session, op } = await open(drupal);
      const { handle, items } = await scanAll(session, op);
      drupal.fault = () => response.clone();
      // Thrown from listItems (the engine keeps the code and retryAfterMs) ...
      const scan = await session.beginScan({ kind: 'all' }, op());
      await assert.rejects(session.listItems(scan.scanId, null, op()), (error) => error.code === code && error.retryAfterMs === after && error.retryable === retryable && !/drupal\.test\/\S/.test(error.message));
      // ... and a page error result from readPage.
      const page = await pageOf(session, op, handle, items, `${first}:en`);
      assert.equal(page.kind, 'error');
      assert.equal(page.diagnostic.code, code, `${response.status}`);
      assert.equal(page.retryAfterMs, after);
      assert.equal(page.retryable, retryable);
    }
  });

  test('a ledger block thrown by op.fetch passes through with its retryAfterMs; reportRateLimit is never called', async () => {
    const { drupal } = smallSite();
    const { session } = await open(drupal);
    let reported = 0;
    const blocked = makeOp(async () => {
      throw Object.assign(new Error('the host\'s rate limit is in force (drupal.test); retry later'), { code: 'SOURCE_RATE_LIMITED', retryAfterMs: 12_000 });
    }, { reportRateLimit: () => (reported += 1) });
    const scan = await session.beginScan({ kind: 'all' }, blocked);
    await assert.rejects(session.listItems(scan.scanId, null, blocked), (error) => error.code === 'SOURCE_RATE_LIMITED' && error.retryAfterMs === 12_000);
    const throttled = makeOp(async () => answer(429, { 'retry-after': '9' }), { reportRateLimit: () => (reported += 1) });
    await assert.rejects(session.listItems(scan.scanId, null, throttled), (error) => error.code === 'SOURCE_RATE_LIMITED');
    assert.equal(reported, 0, 'Drupal throttling is visible in headers: the engine ledger sees it itself');
  });

  test('op.fetch refusals: request budget → SOURCE_LIMIT_EXCEEDED; private address → SOURCE_UNAVAILABLE with the operator fix; cancellation', async () => {
    const { session } = await open(new FakeDrupal());
    const refuse = (message) => makeOp(async () => {
      throw new Error(message);
    });
    const scan = await session.beginScan({ kind: 'all' }, makeOp(async () => answer(200)));
    await assert.rejects(session.listItems(scan.scanId, null, refuse('fetch refused: more than 3 requests')), (e) => e.code === 'SOURCE_LIMIT_EXCEEDED');
    await assert.rejects(session.listItems(scan.scanId, null, refuse('fetch refused: http://drupal.test resolves to a non-public address (an operator can allow it for this source only: operator.allowPrivateHosts)')), (e) => e.code === 'SOURCE_UNAVAILABLE' && /allowPrivateHosts/.test(e.fix));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(session.listItems(scan.scanId, null, makeOp(async () => answer(200), { signal: controller.signal })), (e) => e.code === 'SOURCE_CANCELLED');
  });

  test('connection check: ok per language; a wrong address is a failed check with a diagnostic, not an exception', async () => {
    const { drupal } = smallSite();
    const { session, op } = await open(drupal);
    const check = ok(engineValidate.validateConnectionResult(await session.checkConnection(op())), 'check');
    assert.equal(check.ok, true);
    assert.equal(check.binding, 'http://drupal.test#node--article');
    assert.equal(drupal.requests.length, 2);
    const wrong = await open(drupal, { baseUrl: 'http://drupal.test/sub', languages: [{ langcode: 'en' }] });
    const failed = ok(engineValidate.validateConnectionResult(await wrong.session.checkConnection(wrong.op())), 'check');
    assert.equal(failed.ok, false);
    assert.equal(failed.diagnostics[0].code, 'SOURCE_UNAVAILABLE');
  });
});

describe('credentials (HTTP Basic by reference)', () => {
  const USER = 'reader-user';
  const PASSWORD = 'reader-password-123';
  const header = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

  test('the header is registered as a secret before use and sent on every request, file downloads included', async () => {
    const { drupal, first } = smallSite(new FakeDrupal({ auth: `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}` }));
    const { session, op, secrets } = await open(drupal, undefined, { credentials: { username: USER, password: PASSWORD } });
    assert.ok(secrets.includes(header) && secrets.includes(header.slice(6)), 'registered in create(), before any request');
    assert.equal(drupal.requests.length, 0);
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${first}:en`);
    assert.equal((await readMedia(session, op, handle, `${first}:en`, page.media[0].handle)).kind, 'ready');
    assert.ok(drupal.requests.length > 3);
    assert.ok(drupal.requests.every((r) => r.authorization === header));
    assert.ok(!JSON.stringify([items, page]).includes(PASSWORD));
  });

  test('wrong credentials → SOURCE_UNAUTHORIZED / SOURCE_FORBIDDEN in the check', async () => {
    const drupal = new FakeDrupal({ auth: header });
    const anonymous = await open(drupal);
    assert.equal((await anonymous.session.checkConnection(anonymous.op())).diagnostics[0].code, 'SOURCE_UNAUTHORIZED');
    const wrong = await open(drupal, undefined, { credentials: { username: USER, password: 'not-the-password' } });
    assert.equal((await wrong.session.checkConnection(wrong.op())).diagnostics[0].code, 'SOURCE_FORBIDDEN');
  });

  test('credentials without registerSecret → SOURCE_UNSUPPORTED before any request; one credential alone → SOURCE_CONFIG_INVALID', async () => {
    const drupal = new FakeDrupal();
    const old = await open(drupal, undefined, { credentials: { username: USER, password: PASSWORD }, registerSecret: false });
    const check = await old.session.checkConnection(old.op());
    assert.equal(check.ok, false);
    assert.equal(check.diagnostics[0].code, 'SOURCE_UNSUPPORTED');
    await assert.rejects(old.session.beginScan({ kind: 'all' }, old.op()), (e) => e.code === 'SOURCE_UNSUPPORTED');
    const half = await open(drupal, undefined, { credentials: { username: USER } });
    await assert.rejects(half.session.beginScan({ kind: 'all' }, half.op()), (e) => e.code === 'SOURCE_CONFIG_INVALID');
    assert.equal(drupal.requests.length, 0);
  });
});

describe('observed raw values (contract §3 v2: a save without a new revision keeps the vid)', () => {
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
  const fingerprint = (lines) => sha([...new Set(lines)].sort().join('\n'));

  test('an article page records changed, the raw title/body hashes, the format and the media fingerprint (file UUID + raw alt) it read', async () => {
    const drupal = new FakeDrupal();
    const lead = drupal.addFile({ filename: 'road.jpg', mime: 'image/jpeg', bytes: ROAD });
    const leadMedia = drupal.addMedia({ en: { file: lead, alt: '  A  road\t' } });
    const chart = drupal.addFile({ filename: 'chart.png', mime: 'image/png', bytes: PNG });
    const embedded = drupal.addMedia({ en: { file: chart, alt: 'Chart' } });
    const upload = drupal.addFile({ filename: 'inline.png', mime: 'image/png', bytes: PNG });
    const body = `<p>Look:</p><drupal-media data-entity-type="media" data-entity-uuid="${embedded}" alt="Override"></drupal-media><p><img data-entity-type="file" data-entity-uuid="${upload}" src="/x.png" alt="Inline"></p>`;
    const title = '  Raw\u0007 title  ';
    const id = drupal.addArticle({ translations: { en: { title, alias: '/articles/raw', body } }, media: leadMedia });
    const { session, op } = await open(drupal, { baseUrl: 'http://drupal.test', languages: [{ langcode: 'en' }] });
    const { handle, items } = await scanAll(session, op);
    const page = await pageOf(session, op, handle, items, `${id}:en`);
    assert.equal(page.kind, 'ready', JSON.stringify(page));
    const t = drupal.nodes.get(id).translations.en;
    assert.deepEqual(page.observed, {
      v: '2',
      changed: String(Date.parse(t.changed) / 1000),
      title_sha256: sha(title), // raw, not the cleaned title the page shows
      body_sha256: sha(body),
      body_format: 'basic_html',
      // lead: the media's own raw alt; embedded media: its own alt (the body override is bound by body_sha256); file embed: null
      media: fingerprint([`${lead} ${sha('  A  road\t')}`, `${chart} ${sha('Chart')}`, `${upload} -`]),
      // Which stored file is which Drupal file, in document order (lead, then the body's embeds).
      files: JSON.stringify([['lead', lead, `../media/${lead}.jpg`], ['embedded', chart, `../media/${chart}.png`], ['embedded', upload, `../media/${upload}.png`]]),
    });
    assert.equal((await engineValidate.validatePageResult(page, { nativeId: `${id}:en`, pageId: 'page-1' })).ok, true);
  });

  test('an in-place edit (no new node revision) of title, body, format or alt changes `observed`; the list records every member', async () => {
    const { drupal, first, media } = smallSite();
    const read = async (nativeId) => {
      const { session, op } = await open(drupal);
      const { handle, items } = await scanAll(session, op);
      return pageOf(session, op, handle, items, nativeId);
    };
    const before = await read(`${first}:en`);
    const listBefore = await read('list:en');
    assert.equal(listBefore.observed.v, '2');
    assert.match(listBefore.observed.members, /^[0-9a-f]{64}$/);
    const node = drupal.nodes.get(first);
    const vid = node.vid;
    const t = node.translations.en;
    const original = { ...t };
    for (const [field, value] of [['title', 'Grow herbs, in place'], ['body', '<p>Other body.</p>'], ['format', 'restricted_html']]) {
      Object.assign(t, { [field]: value }); // saved WITHOUT a new revision, same second: vid and changed unchanged
      const edited = await read(`${first}:en`);
      const key = { title: 'title_sha256', body: 'body_sha256', format: 'body_format' }[field];
      assert.notEqual(edited.kind === 'ready' ? edited.observed[key] : 'error', before.observed[key], field);
      if (field !== 'format') assert.notEqual((await read('list:en')).observed.members, listBefore.observed.members, `list ${field}`);
      Object.assign(t, original);
    }
    assert.equal(node.vid, vid);
    const m = drupal.media.get(media).translations.en;
    const alt = m.alt;
    m.alt = 'Another alt'; // the media's alt edited in place (no new media revision, same `changed`)
    assert.notEqual((await read(`${first}:en`)).observed.media, before.observed.media);
    assert.notEqual((await read('list:en')).observed.members, listBefore.observed.members);
    m.alt = alt;
    assert.deepEqual((await read(`${first}:en`)).observed, before.observed);
  });
});
