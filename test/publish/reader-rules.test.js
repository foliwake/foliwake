// A page with closed blocks (`full` of its entry) goes out only with code that declares its right, and never as the
// header or footer of other pages. Here the entries are given; test/publish/page-versions.test.js compiles them.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { sameEntry } from '../../dist/admin/release-entry.js';
import { channel } from '../../dist/admin/release.js';
import { readSide } from '../../dist/core/pages/release-sides.js';
import { HistoryService } from '../../dist/history/origin.js';
import { storedObjects, readEntry } from '../../dist/inspect/entry-objects.js';
import { renderingOf } from '../../dist/inspect/entry-rendering.js';
import { finishTargetStep } from '../../dist/integration/worker-target.js';
import { isMovedKey } from '../../dist/operations/storage-move/records.js';
import { assertMigrationPair } from '../../dist/publish/migration-rules.js';
import { refuseReaderPages } from '../../dist/publish/reader-rules.js';
import { entryDigest, entryObjectKeys } from '../../dist/publish/records.js';
import { digestRecord } from '../../dist/shared/canonical.js';
import {
  CLUB,
  GOLD,
  SECRET,
  closeLivePage,
  preparedCode,
  readySite,
  refusal,
  releasedCode,
  siteYaml,
} from './closed-pages.js';
import { nodeOrigin } from './delivery-origins.js';
import { cleanupAll, helpPage, live, readJson, writeContent } from './helpers.js';
import { done } from './settings-listener.js';

after(cleanupAll);

const PUBLIC = `sha256:${'a'.repeat(64)}`;
const FULL = `sha256:${'b'.repeat(64)}`;
const ID = `cd_${'1'.repeat(64)}`;

function entry(pageId, { right, fields, problems } = {}) {
  const metadata = {
    title: 'T',
    description: null,
    components: [],
    ...(fields ? { fields } : {}),
    ...(problems ? { problems } : {}),
  };
  const full = right === undefined ? {} : { full: { right, body: FULL } };
  return { page_id: pageId, body: PUBLIC, ...full, metadata, media: [], source_digest: PUBLIC };
}

const code = (more = {}) => ({ id: ID, readers: { right: CLUB }, chrome: null, ...more });

test('an ordinary entry keeps its digest and its objects; `full` adds the right and the other body', () => {
  const ordinary = entry('quiz');
  const { page_id, body, metadata, media } = ordinary;
  assert.equal(entryDigest(ordinary, 2), digestRecord({ page_id, body, metadata, media, html_contract: 2 }));
  assert.deepEqual(entryObjectKeys(ordinary, ''), [{ key: `blobs/sha256/${'a'.repeat(64)}`, digest: PUBLIC }]);

  const closed = entry('quiz', { right: CLUB });
  const otherBody = { ...closed, full: { right: CLUB, body: PUBLIC } };
  const digests = [ordinary, closed, entry('quiz', { right: GOLD }), otherBody].map((e) => entryDigest(e, 2));
  assert.equal(new Set(digests).size, 4);
  const keys = entryObjectKeys(closed, 'preview/').map(({ key }) => key);
  assert.deepEqual(keys, [`preview/blobs/sha256/${'a'.repeat(64)}`, `preview/blobs/sha256/${'b'.repeat(64)}`]);
  assert.ok(keys.every(isMovedKey), 'a storage move takes both along');
});

const WRONG_RIGHTS = [1, '', 'Club.Read', '!club.read', 'club..read'].map((right) => ({ right, body: FULL }));

test('the inspection reads both bodies, has the same digest, and finds a damaged `full`', () => {
  const closed = entry('quiz', { right: CLUB });
  const work = renderingOf(closed, 2);
  let step = work.next();
  while (!step.done) step = work.next();
  assert.equal(step.value, entryDigest(closed, 2));

  assert.equal(readEntry(closed).status, 'known');
  const bodies = [...storedObjects(closed, 'live')].filter(({ role }) => role === 'body');
  assert.deepEqual(
    bodies.map(({ target }) => target.key),
    [`blobs/sha256/${'a'.repeat(64)}`, `blobs/sha256/${'b'.repeat(64)}`],
  );
  for (const full of [null, {}, { right: CLUB }, { right: CLUB, body: 'x' }, ...WRONG_RIGHTS]) {
    assert.equal(readEntry({ ...closed, full }).status, 'unreadable', JSON.stringify(full));
  }
});

test('the rule: the right of the code, and no header or footer', () => {
  const entries = { '/': entry('home'), '/quiz': entry('quiz', { right: CLUB }) };
  refuseReaderPages(entries, code());
  refuseReaderPages({ '/': entry('home') }, code({ readers: undefined }));
  const refused = (given, of, expected) => assert.throws(() => refuseReaderPages(given, of), expected);
  refused(entries, code({ readers: undefined }), { code: 'ACCESS_NOT_CONFIGURED', message: /quiz.*no `readers`/ });
  refused(entries, code({ readers: { right: GOLD } }), { code: 'ACCESS_RIGHT_UNKNOWN', message: /club\.gold/ });
  refused(entries, code({ chrome: { header: '/quiz' } }), { code: 'ACCESS_UNSUPPORTED', message: /header or footer/ });
  const named = { ...entries, '/': entry('home', { fields: { footer: '/quiz' } }) };
  refuseReaderPages(named, code());
  refused(named, code({ chrome: { header: '/nav' } }), { code: 'ACCESS_UNSUPPORTED', message: /quiz/ });
});

test('a migration pair is checked whole: a page with problems is closed, or names a closed page, all the same', () => {
  const artifact = { id: ID, descriptor: { components: {} }, templates: null, shell: {} };
  const soft = { problems: ['BLOCKS_UNKNOWN'] };
  const closed = { '/quiz': entry('quiz', { right: CLUB, ...soft }) };
  assert.throws(() => assertMigrationPair(closed, artifact), { code: 'ACCESS_NOT_CONFIGURED' });
  const shown = {
    '/': entry('home', { fields: { header: '/quiz' }, ...soft }),
    '/quiz': entry('quiz', { right: CLUB }),
  };
  const withChrome = { ...artifact, readers: { right: CLUB }, shell: { chrome: { footer: '/end' } } };
  assert.throws(() => assertMigrationPair(shown, withChrome), { code: 'ACCESS_UNSUPPORTED' });
});

/** A site with the right and a live closed page at /help. */
async function closedSite(t) {
  const site = await readySite(t);
  const first = (await live(site.store)).sr.code_release;
  const codeRelease = await releasedCode(site, siteYaml(CLUB));
  done(await site.publisher.publish({ pages: ['home', 'help'] }));
  const full = await closeLivePage(site.store, '/help');
  return { ...site, first, codeRelease, full };
}

test('releasing or going back to code without the right of live pages is refused and names them', async (t) => {
  const site = await closedSite(t);
  const { store, publisher, first } = site;
  for (const [yaml, expected, pattern] of [
    [siteYaml(null), 'ACCESS_NOT_CONFIGURED', /Page\(s\) help .*no `readers`/],
    [siteYaml(GOLD), 'ACCESS_RIGHT_UNKNOWN', /Page\(s\) help .*migration prepare/],
    [siteYaml(CLUB, 'chrome: { footer: /help }\n'), 'ACCESS_UNSUPPORTED', /Page\(s\) help /],
  ]) {
    const codeRelease = await preparedCode(site, yaml);
    assert.match(await refusal(store, expected, () => publisher.promoteCode({ codeRelease })), pattern);
  }
  await refusal(store, 'ACCESS_NOT_CONFIGURED', () => publisher.rollbackCode({ to: first }));
  await releasedCode(site, siteYaml(CLUB, 'chrome: { footer: /end }\n'));
});

test('other pages are published around a closed one, unless they make it a header', async (t) => {
  const site = await closedSite(t);
  const { ws, store, publisher, full } = site;
  await releasedCode(site, siteYaml(CLUB, 'chrome: { footer: /end }\n'));
  await writeContent(ws, 'questions.md', helpPage('Ask.', '/questions').replace('id: help', 'id: questions'));
  done(await publisher.publish({ pages: ['questions'] }));
  assert.deepEqual((await live(store)).cr.entries['/help'].full, full);

  const naming = helpPage('Ask.', '/questions').replace('id: help', 'id: questions\nheader: /help');
  await writeContent(ws, 'questions.md', naming);
  const publish = () => publisher.publish({ pages: ['questions'] });
  assert.match(await refusal(store, 'ACCESS_UNSUPPORTED', publish), /Page\(s\) help /);
  const preview = () => publisher.preview({ pages: ['questions'] });
  await refusal(store, 'ACCESS_UNSUPPORTED', preview);
});

test('a preview copies both bodies of a live page, and no address serves the full one', async (t) => {
  const { store, publisher, full } = await closedSite(t);
  const { siteRelease } = done(await publisher.preview({ pages: ['home'] }));
  const hex = full.body.slice('sha256:'.length);
  assert.equal((await store.get(`preview/blobs/sha256/${hex}`)).status, 'ok');

  const sides = [await channel(store, 'preview'), await channel(store, 'live')];
  const [now, before] = sides.map(({ entries }) => entries.get('help').entry);
  assert.deepEqual(now.full, full);
  assert.ok(sameEntry(now, before));
  assert.ok(!sameEntry(now, { ...before, full: { ...full, right: GOLD } }));
  const { ref } = await live(store);
  const [shown, onLive] = [
    await readSide(store, 'preview', siteRelease),
    await readSide(store, 'live', ref.site_release),
  ];
  assert.equal(shown.entries.get('help').rendering, onLive.entries.get('help').rendering);

  for (const options of [{ channel: 'live' }, { channel: 'preview', liveUrl: null }]) {
    const { ask } = await nodeOrigin(t, store, options);
    for (const route of ['/help', '/help.plain.html', '/help.md', `/blobs/sha256/${hex}`, `/media/${hex}.html`]) {
      const { text } = await ask(route);
      assert.ok(!text.includes(SECRET), `${options.channel} ${route}`);
    }
    assert.equal((await ask('/help')).status, 200);
    assert.equal((await ask('/help.plain.html')).status, 200);
  }
  const { ask } = await nodeOrigin(t, store, { channel: 'preview', liveUrl: null });
  const markdown = await ask('/help.md');
  assert.equal(markdown.status, 404);
  assert.equal(markdown.headers.get('x-markdown-unavailable'), 'closed-blocks');
  assert.equal((await ask('/index.md')).status, 200, 'an ordinary page keeps its Markdown');
});

test('a preview on other code needs the right there and in live code', async (t) => {
  const site = await closedSite(t);
  const { store, publisher } = site;
  const without = await preparedCode(site, siteYaml(null));
  const onIt = () => publisher.preview({ pages: ['home'], compilationCode: without });
  await refusal(store, 'ACCESS_NOT_CONFIGURED', onIt);
  const same = await preparedCode(site, siteYaml(CLUB, 'links: { external: [/shop/**] }\n'));
  done(await publisher.preview({ pages: ['home'], compilationCode: same }));
  const { site_release: id } = await readJson(store, 'refs/preview.json');
  assert.equal((await readJson(store, `preview/site-releases/${id}.json`)).prepared_for_code, same);
});

/** The store as it is, but without these keys. */
const without = (store, ...keys) => ({
  ...store,
  get: (key) => (keys.includes(key) ? Promise.resolve({ status: 'missing' }) : store.get(key)),
});

test('a version of the site without the full body is not complete in its history', async (t) => {
  const { store, full } = await closedSite(t);
  const { ref } = await live(store);
  const availabilityIn = (read) => {
    const sites = [{ id: 'local', store: read, liveHosts: ['club.example.com'] }];
    const history = new HistoryService({ sites, adminAlive: () => true, log() {} });
    return history.availability('local', ref.site_release);
  };
  assert.equal((await availabilityIn(store)).state, 'available');
  const key = `blobs/sha256/${full.body.slice('sha256:'.length)}`;
  const { state, problems } = await availabilityIn(without(store, key));
  assert.equal(state, 'partially_unavailable');
  assert.deepEqual(problems, [{ object: key, problem: 'missing' }]);
});

test('a review in Drupal refuses a closed page, asked for or related', async (t) => {
  const { store, publisher } = await closedSite(t);
  const { siteRelease } = done(await publisher.preview({ pages: ['home'] }));
  const reviewOf = (read, { mapped = [], sourcePages = [] }) => {
    const engine = { store: read, siteId: 'local', notReread: async () => [] };
    const targets = { insertTarget() {} };
    const finish = finishTargetStep({ at: () => new Date(), set() {} });
    const result = { snapshot: 'ss_1', proofs: [], mapped, sourcePages };
    return finish({ engine, store: targets, config: { id: 'c', sourceId: 's' } }, { result }, siteRelease, {});
  };
  const mapped = (pageId) => [{ uuid: 'u', lang: 'en', pageId, path: '/' }];
  await reviewOf(store, { mapped: mapped('home') });
  const refused = { code: 'PREVIEW_FAILED', message: /Page help has blocks with.*Nothing was published/ };
  await assert.rejects(reviewOf(store, { mapped: mapped('help') }), refused);
  const related = { mapped: mapped('home'), sourcePages: [{ pageId: 'help', nativeId: 'list:en' }] };
  await reviewOf(store, related);
  await assert.rejects(reviewOf(without(store, 'refs/live.json'), related), refused);
});
