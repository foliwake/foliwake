// Pictures of entities (structured-content.md §2.5, §5.3): a picture display shows a code picture
// (`collections/<name>/…`, a `file` field with `"from": "code"`) with the HTML of an image kind of `references/`:
// the same `<img>` bytes, the same media key and the same stored type, so the same response headers. The fixtures are
// synthetic: a scoped image kind `mark`, keys like `1.1`, a localized name, a width and a height.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { codeFileHeaders } from '@foliwake/release-formats/code-files';

import { folderReading } from '../../dist/collections/reading.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';
import { createWorkspace } from '../integration/helpers.js';
import { done, T } from './entity-site.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\n';
const NAME = { en: 'A round mark', de: 'Ein rundes Zeichen' };

/** The image kind of `references/` the collection replaces: one set per region. */
const TABLE = {
  schema: 'foliwake-references/1',
  render: 'image',
  pattern: '^[0-9A-Z]+(?:\\.[0-9]+)*$',
  by: 'region',
  sets: { xa: { 1.1: { image: 'mark/xa/1.1.svg', name: NAME, width: 700, height: 600 } } },
};

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'code',
  fields: [
    { name: 'code', type: 'string', public: true, pattern: '^[0-9A-Z]+(?:\\.[0-9]+)*$' },
    { name: 'region', type: 'string', public: true },
    { name: 'image', type: 'file', kinds: ['image'], from: 'code', public: true },
    { name: 'name', type: 'string', localized: true, public: true },
    { name: 'width', type: 'int', public: true },
    { name: 'height', type: 'int', public: true },
  ],
  display: { image: 'image', alt: 'name', width: 'width', height: 'height' },
};

const COLLECTION = {
  schema: 'foliwake-collection/1',
  model: 'mark',
  from: { path: 'data/marks.json' },
  rows: { acknowledge: 'every row of mark is public' },
  scope: { field: 'region', page: 'region' },
};

const ROWS = [{ code: '1.1', region: 'xa', image: 'xa/1.1.svg', name: NAME, width: 700, height: 600 }];

const BODY = 'Stop at `mark:1.1`, see [the round one](mark:1.1).';
const PAGE = `---\nid: signs\npath: /signs\ntitle: Signs\nlang: de\nregion: xa\n---\n\n# Signs\n\n${BODY}\n`;

/** A site whose code is `files` (path → text), with the page; published once. */
async function publishedSite(files) {
  const workspace = await createWorkspace();
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(workspace.file(file)), { recursive: true });
    await workspace.write(file, text);
  }
  await workspace.write('content/signs.md', PAGE);
  await workspace.write('site.yaml', 'version: 1\npageImage: first\n');
  await workspace.commit('site');
  const store = createMemoryStore();
  const collections = { ...folderReading(workspace.file('content')), secrets: async () => secretMatcher([]) };
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', collections });
  done(await publisher.init({ requestedBy: 'test' }));
  done(await publisher.publish({ requestedBy: 'test', pages: ['signs'] }));
  return { workspace, store, publisher };
}

async function json(store, key) {
  return JSON.parse((await store.get(key)).body.toString('utf8'));
}

/** The live entry of the page, its HTML, and its media objects. */
async function livePage({ store }) {
  const ref = await json(store, 'refs/live.json');
  const sr = await json(store, `site-releases/${ref.site_release}.json`);
  const cr = await json(store, `content-releases/${sr.content_release}.json`);
  const entry = Object.values(cr.entries).find((e) => e.page_id === 'signs');
  const body = (await store.get(`blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
  const media = await Promise.all(entry.media.map(async (key) => [key, await store.get(key)]));
  return { entry, body, media };
}

const imgs = (body) => body.match(/<img [^>]*>/g) ?? [];

test('a code picture renders the same <img> as an image kind, at the same media key and type', T, async () => {
  const kind = await publishedSite({
    'references/mark.json': JSON.stringify(TABLE),
    'references/mark/xa/1.1.svg': SVG,
  });
  const entity = await publishedSite({
    'models/mark.json': JSON.stringify(MODEL),
    'collections/mark.json': JSON.stringify(COLLECTION),
    'collections/mark/xa/1.1.svg': SVG,
    'content/data/marks.json': JSON.stringify(ROWS),
  });
  try {
    const before = await livePage(kind);
    const after = await livePage(entity);
    assert.equal(imgs(before.body).length, 2);
    assert.deepEqual(imgs(after.body), imgs(before.body), 'byte-identical <img> HTML');
    for (const { entry } of [before, after]) assert.equal(entry.metadata.image, undefined, 'never the page image');
    assert.match(imgs(after.body)[0], /alt="Ein rundes Zeichen"/);
    assert.match(imgs(after.body)[1], /alt="the round one"/);
    assert.deepEqual(
      after.media.map(([key]) => key),
      before.media.map(([key]) => key),
    );
    const [[key, stored]] = after.media;
    assert.match(key, /^media\/[0-9a-f]{64}\.svg$/);
    assert.equal(stored.body.toString('utf8'), SVG);
    const typeOf = (object) => object.contentType ?? object.metadata?.contentType ?? object.httpMetadata?.contentType;
    assert.equal(typeOf(stored), typeOf(before.media[0][1]));
    assert.equal(typeOf(stored), 'image/svg+xml');
    assert.deepEqual(codeFileHeaders(path.extname(key)), codeFileHeaders('.svg'), 'served with the SVG sandbox');
    assert.deepEqual(Object.keys(after.entry.metadata.entities.versions), ['mark']);
  } finally {
    kind.publisher.close();
    entity.publisher.close();
    await kind.workspace.remove();
    await entity.workspace.remove();
  }
});

test('code releases capture the pictures under collections/<name>/, and only for a collection', T, async () => {
  const { isCodeInput } = await import('../../dist/publish/git.js');
  const { configFileProblems } = await import('../../dist/publish/code-config-checks.js');
  for (const file of ['collections/mark/xa/1.1.svg', 'collections/mark/a.png', 'collections/mark.json']) {
    assert.equal(isCodeInput(file), true, file);
  }
  for (const file of [
    'collections/mark/a.js',
    'collections/mark/../x.svg',
    'models/mark/a.svg',
    'collections/Mark/a.svg',
  ]) {
    assert.equal(isCodeInput(file), false, file);
  }
  const files = (extra) => new Map(Object.entries({ ...extra }).map(([file, text]) => [file, Buffer.from(text)]));
  const code = { 'models/mark.json': JSON.stringify(MODEL), 'collections/mark.json': JSON.stringify(COLLECTION) };
  assert.deepEqual(configFileProblems(files({ ...code, 'collections/mark/xa/1.1.svg': SVG })), []);
  const stray = configFileProblems(files({ ...code, 'collections/other/1.1.svg': SVG }));
  assert.equal(stray.length, 1);
  assert.match(stray[0], /collections\/other\/ holds pictures, and there is no collection "other"/);
});

test('a picture display of an entity without a picture is refused in a preview, never a broken path', T, async () => {
  const empty = [{ ...ROWS[0], image: null }];
  const site = await publishedSite({
    'models/mark.json': JSON.stringify(MODEL),
    'collections/mark.json': JSON.stringify(COLLECTION),
    'collections/mark/xa/1.1.svg': SVG,
    'content/data/marks.json': JSON.stringify(ROWS),
  });
  try {
    await site.workspace.write('content/data/marks.json', JSON.stringify(empty));
    const preview = await site.publisher.preview({ requestedBy: 'test' });
    const left = preview.leftOut.find((p) => p.page === 'signs');
    assert.deepEqual(
      left.diagnostics.map((d) => d.code),
      ['ENTITY_FILE_MISSING', 'ENTITY_FILE_MISSING'],
    );
    assert.match(left.diagnostics[0].message, /`mark:1\.1` shows a picture, and its field "image" holds none/);
  } finally {
    site.publisher.close();
    await site.workspace.remove();
  }
});
