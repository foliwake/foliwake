// Pages with closed blocks through the publisher: previewed, published, changed, rebuilt with another right and rolled
// back. Both bodies go live as they were reviewed, and no public answer, index or sitemap has a closed phrase.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { comparePages } from '../../dist/core/content/changes.js';
import { readLiveSiteBlocks } from '../../dist/operations/site-content.js';
import { blobKey } from '../../dist/publish/records.js';
import { canonicalJson } from '../../dist/shared/canonical.js';
import { CLUB, GOLD, preparedCode, readySite, refusal, releasedCode, siteYaml } from './closed-pages.js';
import { nodeOrigin } from './delivery-origins.js';
import { cleanupAll, dbIn, git, live, open, readJson } from './helpers.js';
import { done } from './settings-listener.js';

after(cleanupAll);

const TEXT = 'SecretOne: more light at the same speed.';
const NEXT = 'SecretTwo: less depth of field.';
const TITLE = 'SecretTitle';
const SECRETS = ['SecretOne', 'SecretTwo', TITLE, 'secret-anchor'];
const BLOCKS = {
  note: { fields: [{ name: 'text', type: 'text', max: null }] },
  invite: { fields: [{ name: 'text', type: 'text' }] },
  explanation: {
    details: 'title',
    fields: [
      { name: 'title', type: 'heading', level: 3 },
      { name: 'text', type: 'text', max: null },
    ],
  },
};
const INDEX = `version: 1
indices:
  quizzes:
    include: ["/**"]
    target: /quizzes.json
    properties: [title, description]
`;

const block = (opener, ...content) => [opener, ...content, ':::'].join('\n\n');
const closedBlock = (right, text) => block(`:::explanation {access=${right}}`, `### ${TITLE} {#secret-anchor}`, text);

/** The quiz page; `right` null: nothing of it is closed. */
function quizPage({ right = CLUB, text = TEXT, open = 'Which setting?' } = {}) {
  const marked = [block(`:::invite {access=!${right}}`, 'Members see why.'), closedBlock(right, text)];
  const blocks = [block(':::note', open), ...(right === null ? [] : marked)].join('\n\n');
  const front = 'id: quiz\npath: /quiz\ntitle: Camera quiz\ndescription: Two settings.\nauthoring: blocks-v3\n';
  return `---\n${front}---\n\n# Camera quiz\n\n${blocks}\n`;
}

const write = ({ ws }, page) => writeFile(path.join(ws, 'content', 'quiz.md'), quizPage(page));

/** A site with the club's blocks, whose generated descriptor declares them; live code has `yaml`. */
async function clubSite(t, yaml = siteYaml(CLUB, 'sitemap: true\n')) {
  const hooks = {};
  const site = await readySite(t, { hooks, liveUrl: 'https://club.example.com' });
  for (const [name, definition] of Object.entries(BLOCKS)) {
    await mkdir(path.join(site.ws, 'components', name), { recursive: true });
    await writeFile(path.join(site.ws, 'components', name, `${name}.json`), JSON.stringify(definition));
  }
  const file = path.join(site.ws, 'components', 'components.json');
  const descriptor = JSON.parse(await readFile(file, 'utf8'));
  for (const name of Object.keys(BLOCKS)) descriptor.components[name] = { css: false, js: false };
  await writeFile(file, JSON.stringify(descriptor));
  await writeFile(path.join(site.ws, 'query.yaml'), INDEX);
  git(site.ws, 'add', 'query.yaml');
  const codeRelease = await releasedCode(site, yaml);
  done(await site.publisher.publish({ pages: ['home'] }));
  return { ...site, hooks, codeRelease };
}

const preview = async ({ publisher }, request = { pages: ['quiz'] }) =>
  done(await publisher.preview(request)).siteRelease;
const reviewed = async (site, id) =>
  done(await site.publisher.publish({ pages: ['quiz'], expect: { preview: id } })).siteRelease;
const entryOf = async ({ store }) => (await live(store)).cr.entries['/quiz'];

async function previewEntry({ store }) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  return (await readJson(store, `preview/content-releases/${sr.content_release}.json`)).entries['/quiz'];
}

const html = async ({ store }, digest, prefix = '') =>
  (await store.get(`${prefix}${blobKey(digest)}`)).body.toString('utf8');

test('both bodies go from the preview to live as they are, and a rollback brings the text back', async (t) => {
  const site = await clubSite(t);
  await write(site, {});
  const first = await preview(site);
  const shown = await previewEntry(site);
  const firstLive = await reviewed(site, first);
  const a = await entryOf(site);
  assert.deepEqual([a.body, a.full], [shown.body, shown.full]);
  assert.equal(a.full.right, CLUB);
  for (const digest of [a.body, a.full.body]) {
    assert.equal(await html(site, digest), await html(site, digest, 'preview/'));
  }
  assert.match(await html(site, a.full.body), /<details>\n<summary><h3 [^>]*>SecretTitle/);
  assert.match(await html(site, a.body), /Members see why/);

  // Only the closed text changes: the public body keeps its bytes, and the page is a changed one.
  await write(site, { text: NEXT });
  const second = await preview(site);
  const b = await previewEntry(site);
  assert.equal(b.body, a.body);
  assert.notEqual(b.full.body, a.full.body);
  assert.notEqual(b.source_digest, a.source_digest);
  await reviewed(site, second);
  assert.match(await html(site, (await entryOf(site)).full.body), /SecretTwo/);

  done(await site.publisher.rollback({ to: firstLive }));
  assert.deepEqual(await entryOf(site), a);
  assert.match(await html(site, a.full.body), /SecretOne/);
});

test('the last closed block taken out leaves an ordinary page; a rollback closes it again', async (t) => {
  const site = await clubSite(t);
  await write(site, {});
  const before = await reviewed(site, await preview(site));
  const closed = await entryOf(site);
  await write(site, { right: null });
  await reviewed(site, await preview(site));
  const open = await entryOf(site);
  assert.equal(Object.hasOwn(open, 'full'), false);
  assert.ok(!canonicalJson(open).includes(closed.full.body));
  done(await site.publisher.rollback({ to: before }));
  assert.deepEqual(await entryOf(site), closed);
});

test('no public or preview address, index, sitemap or code file has a closed phrase', async (t) => {
  const site = await clubSite(t);
  const { store } = site;
  await write(site, {});
  await reviewed(site, await preview(site));
  const { sr } = await live(store);
  const code = Object.keys((await readJson(store, `code-releases/${sr.code_release}.json`)).files);
  const routes = ['/quiz', '/quiz.plain.html', '/quiz.md', '/quizzes.json', '/sitemap.xml', '/nowhere'];
  const files = code.map((file) => `/code/${sr.code_release}/${file}`);
  const answered = { live: 0, preview: 0 };
  for (const options of [{ channel: 'live' }, { channel: 'preview', liveUrl: null }]) {
    const { ask } = await nodeOrigin(t, store, options);
    for (const route of [...routes, ...files]) {
      for (const method of ['GET', 'HEAD']) {
        const { status, text, headers } = await ask(route, { method });
        const said = `${text}\n${JSON.stringify([...headers])}`;
        for (const secret of SECRETS) assert.ok(!said.includes(secret), `${options.channel} ${route}: ${secret}`);
        if (status === 200) answered[options.channel] += 1;
      }
    }
    assert.match((await ask('/quiz')).text, /Members see why/);
  }
  assert.ok(answered.live > 10 && answered.preview > 10, JSON.stringify(answered));
  // What a release record says of the page is public too.
  const record = (await store.get(`content-releases/${sr.content_release}.json`)).body.toString('utf8');
  for (const secret of SECRETS) assert.ok(!record.includes(secret), secret);
});

test('another right is a rebuild: the texts keep their digests, the right changes, a rollback restores it', async (t) => {
  const site = await clubSite(t);
  const { store, publisher } = site;
  await write(site, {});
  const before = await reviewed(site, await preview(site));
  const x = await entryOf(site);

  const gold = await preparedCode(site, siteYaml(GOLD, 'sitemap: true\n'));
  await refusal(store, 'ACCESS_RIGHT_UNKNOWN', () => publisher.promoteCode({ codeRelease: gold }));
  await write(site, { right: GOLD });
  await refusal(store, 'PUBLISH_CONTENT_INVALID', () => publisher.publish({ pages: ['quiz'] }));

  const prepared = done(await publisher.prepareMigration({ codeRelease: gold })).siteRelease;
  const y = await previewEntry(site);
  assert.deepEqual(y.full, { right: GOLD, body: x.full.body });
  assert.equal(y.body, x.body);
  assert.notEqual(y.source_digest, x.source_digest, 'the page is in the list of changes');
  const review = await publisher.reviewMigration(prepared);
  assert.equal(review.contract, null);

  done(await publisher.commitMigration({ preview: prepared }));
  assert.deepEqual((await entryOf(site)).full, y.full);
  assert.equal((await live(store)).sr.code_release, gold);
  done(await publisher.rollback({ to: before }));
  assert.deepEqual(await entryOf(site), x);
  assert.equal((await live(store)).sr.code_release, site.codeRelease);
});

test('marks before the code: an ordinary preview leaves the page out, a migration builds both', async (t) => {
  const site = await clubSite(t, siteYaml(null, 'sitemap: true\n'));
  const { store, publisher } = site;
  await write(site, {});
  const skipping = done(await publisher.preview({}));
  const [left] = skipping.leftOut.filter(({ page }) => page === 'quiz');
  assert.deepEqual(
    left.diagnostics.map(({ code }) => code),
    ['ACCESS_NOT_CONFIGURED'],
  );
  assert.equal(await previewEntry(site), undefined);

  const codeRelease = await preparedCode(site, siteYaml(CLUB, 'sitemap: true\n'));
  const onIt = () => publisher.preview({ compilationCode: codeRelease });
  assert.match(await refusal(store, 'ACCESS_NOT_CONFIGURED', onIt), /live code has no `readers`.*migration prepare/);
  const added = done(await publisher.prepareMigration({ codeRelease, add: ['quiz'] })).siteRelease;
  done(await publisher.commitMigration({ preview: added }));
  assert.equal((await entryOf(site)).full.right, CLUB);
});

test('while new code waits, the reviewed source goes live with the same right and the same closed blocks', async (t) => {
  const site = await clubSite(t);
  const { publisher } = site;
  await write(site, {});
  await reviewed(site, await preview(site));
  const waiting = await preparedCode(site, siteYaml(CLUB, 'sitemap: true\nlinks: { external: [/shop/**] }\n'));
  done(await publisher.prepareMigration({ codeRelease: waiting }));
  await write(site, { text: NEXT });
  const id = await preview(site);
  const shown = await previewEntry(site);
  await reviewed(site, id);
  const now = await entryOf(site);
  assert.deepEqual([now.full.right, now.source_digest], [CLUB, shown.source_digest]);
  assert.match(await html(site, now.full.body), /SecretTwo/);

  await write(site, { text: TEXT });
  const changed = await publisher.publish({ pages: ['quiz'], expect: { preview: id } });
  assert.equal(changed.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(changed));
  assert.deepEqual(await entryOf(site), now);
});

test('a page that cannot be compiled leaves live as it is, with both bodies', async (t) => {
  const site = await clubSite(t);
  const { store, publisher } = site;
  await write(site, {});
  await reviewed(site, await preview(site));
  const before = await entryOf(site);
  for (const page of [{ text: 'See [the rules](/rules).' }, { right: 'club.other' }]) {
    await write(site, page);
    await refusal(store, 'PUBLISH_CONTENT_INVALID', () => publisher.publish({ pages: ['quiz'] }));
  }
  assert.deepEqual(await entryOf(site), before);
});

test('code without the right that goes live meanwhile stops the publication', async (t) => {
  const site = await clubSite(t);
  const { store, publisher, hooks } = site;
  await write(site, {});
  const without = await preparedCode(site, siteYaml(null, 'sitemap: true\n'));
  const other = await open(site.ws, store, {
    dbPath: dbIn(site.ws, 'other.sqlite'),
    purger: null,
    settingsDelivery: async () => null,
  });
  t.after(() => other.close());
  const sourceRevision = `git:${git(site.ws, 'rev-parse', 'HEAD')}`;
  let once = true;
  hooks.beforeCas = async () => {
    if (!once) return;
    once = false;
    done(await other.promoteCode({ codeRelease: without, sourceRevision }));
  };
  const result = await publisher.publish({ pages: ['quiz'] });
  assert.equal(result.code, 'ACCESS_NOT_CONFIGURED', JSON.stringify(result));
  assert.equal(await entryOf(site), undefined);
});

test('a sync and the list of changes compile a closed page with the right of live code', async (t) => {
  const site = await clubSite(t);
  const { ws, store } = site;
  assert.deepEqual((await readLiveSiteBlocks(store)).readers, { right: CLUB });
  await write(site, {});
  await reviewed(site, await preview(site));
  const stateOf = async () => {
    const { rows } = await comparePages({ cwd: ws, contentRoot: path.join(ws, 'content'), store });
    return rows.find(({ id }) => id === 'quiz').state;
  };
  assert.equal(await stateOf(), 'unchanged');
  await write(site, { text: NEXT });
  assert.equal(await stateOf(), 'changed');
});

// That every record of a site without `readers` keeps its bytes: test/compat/golden-records.test.js.
test('ordinary pages make the same content release with `readers` and without', async (t) => {
  const releases = [];
  for (const right of [null, CLUB]) {
    const site = await clubSite(t, siteYaml(right, 'sitemap: true\n'));
    await write(site, { right: null });
    done(await site.publisher.publish({ pages: ['help', 'questions'] }));
    const { cr, sr } = await live(site.store);
    for (const entry of Object.values(cr.entries)) assert.equal(Object.hasOwn(entry, 'full'), false);
    releases.push(sr.content_release);
  }
  assert.equal(releases[0], releases[1]);
});
