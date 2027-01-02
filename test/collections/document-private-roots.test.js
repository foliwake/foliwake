// The folders collections read documents from are private whenever site code declares them: without the setting
// `collections`, or with a folder that is not there, nothing of the site is previewed, published or released.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { test } from 'node:test';

import {
  checkSnapshotDocumentRoots,
  documentRoots,
  editedDocumentRoots,
  siteDocumentRoots,
} from '../../dist/collections/document-roots.js';
import { collectionSyncOptions } from '../../dist/collections/sync-options.js';
import { contentFolderRoot, openSiteContentRoot } from '../../dist/operations/site-content.js';
import { createDevSite } from '../../dist/server/dev-site.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { makeSite, NO_PUBLISHED } from '../sources/helpers.js';
import {
  asPage,
  english,
  french,
  PLACE_MODEL,
  placeFiles,
  placesCode,
  placesConfig,
  ROOT,
} from './document-records.js';
import {
  codeOf,
  collection,
  done,
  entitySite,
  MODEL,
  page,
  previewed,
  publishReviewed,
  T,
  writeCode,
} from './entity-site.js';

const CODE = { model: PLACE_MODEL, config: placesConfig() };
const PAGES = { guide: 'Near `events:place-39`.', about: 'An ordinary page.' };
const files = (count = 40) => placeFiles(count, `content/${ROOT}/`);

async function placesSite(code = CODE, more = files()) {
  return entitySite({ code, pages: PAGES, files: more });
}

/** The site as its configuration gives it to whoever opens its content. */
function configured(site, collections) {
  const settings = { root: './content' };
  const source = { id: 'content', plugin: 'local-markdown', owns: ['/'], settings };
  const opened = makeSite({ dir: site.workspace.cwd, sources: [source] });
  return { ...opened, codeRoot: site.workspace.cwd, ...(collections ? { collections } : {}) };
}

const refused = (result, code, message) => {
  assert.equal(codeOf(result), code, JSON.stringify(result));
  assert.match(result.message ?? result.error.message, message);
};

test('forty records from documents: previewed, published, and shown on a page; none of them is a page', T, async () => {
  const site = await placesSite();
  try {
    done(await publishReviewed(site, ['guide', 'about'], await previewed(site)));
    const live = await site.live('guide');
    assert.match(await site.body(live), />Place 39<\/span>/);
    const listed = await site.json(`content-releases/${(await liveRelease(site)).content_release}.json`);
    assert.deepEqual(Object.keys(listed.entries).sort(), ['/about', '/guide']);
  } finally {
    await site.close();
  }
});

async function liveRelease(site) {
  const { site_release: release } = await site.json('refs/live.json');
  return site.json(`site-releases/${release}.json`);
}

test('without the setting a preview, a publication and code are refused, and live stays', T, async () => {
  const site = await placesSite(CODE, { ...files(2), [`content/${ROOT}/draft.md`]: asPage('draft') });
  try {
    done(await site.publisher.publish({ pages: ['about'], requestedBy: 'test' }));
    const live = await site.json('refs/live.json');
    const code = await site.publisher.prepareCode({ requestedBy: 'test' });
    await site.reopen({ collections: null });
    const off = /collections\/events\.json reads private documents, .*`collections: \{\}`/;
    const by = { requestedBy: 'test' };
    refused(await site.publisher.preview(by), 'COLLECTION_DOCUMENTS_OFF', off);
    refused(await site.publisher.publish({ ...by, pages: ['about'] }), 'COLLECTION_DOCUMENTS_OFF', off);
    refused(await site.publisher.prepareCode(by), 'COLLECTION_DOCUMENTS_OFF', off);
    const { codeRelease } = code;
    refused(await site.publisher.promoteCode({ ...by, codeRelease }), 'COLLECTION_DOCUMENTS_OFF', off);
    refused(await site.publisher.prepareMigration({ ...by, codeRelease }), 'COLLECTION_DOCUMENTS_OFF', off);
    assert.deepEqual(await site.json('refs/live.json'), live);
    assert.equal(await site.preview('draft'), null);
  } finally {
    await site.close();
  }
});

for (const [what, root] of Object.entries({
  'a misspelt root': 'place-recordz',
  'another letter case': 'Place-Records',
})) {
  test(`${what} is refused before the real folder can become pages`, T, async () => {
    const draft = { [`content/${ROOT}/draft.md`]: asPage('draft') };
    const site = await placesSite({ ...CODE, config: placesConfig({ path: root }) }, { ...files(2), ...draft });
    try {
      const missing = new RegExp(`no folder ${root}, spelled exactly so`);
      refused(await site.publisher.preview({ requestedBy: 'test' }), 'COLLECTION_DOCUMENTS_MISSING', missing);
      const publish = { pages: ['about'], requestedBy: 'test' };
      refused(await site.publisher.publish(publish), 'COLLECTION_DOCUMENTS_MISSING', missing);
      const { codeRelease } = await site.publisher.prepareCode({ requestedBy: 'test' });
      const promote = { codeRelease, requestedBy: 'test' };
      refused(await site.publisher.promoteCode(promote), 'COLLECTION_DOCUMENTS_MISSING', missing);
      assert.equal(await site.preview('draft'), null);
      const config = configured(site, true);
      await assert.rejects(openSiteContentRoot(config), { code: 'COLLECTION_DOCUMENTS_MISSING' });
      const folder = site.workspace.file('content');
      await assert.rejects(contentFolderRoot(config, folder), { code: 'COLLECTION_DOCUMENTS_MISSING' });
    } finally {
      await site.close();
    }
  });
}

test('a folder without a record is refused like one that is not there', T, async () => {
  const decoy = {
    'content/decoy/readme.md': 'A note.',
    'content/decoy/photos/lake.jpg': 'JPG',
    'content/decoy/.old/en.md': english('Lake'),
    [`content/${ROOT}/draft.md`]: asPage('draft'),
  };
  const site = await placesSite({ ...CODE, config: placesConfig({ path: 'decoy' }) }, { ...files(2), ...decoy });
  try {
    const empty = /the folder decoy holds no record of a collection/;
    refused(await site.publisher.preview({ requestedBy: 'test' }), 'COLLECTION_DOCUMENTS_MISSING', empty);
    assert.equal(await site.preview('draft'), null);
    await assert.rejects(openSiteContentRoot(configured(site, true)), { code: 'COLLECTION_DOCUMENTS_MISSING' });
  } finally {
    await site.close();
  }
});

test('a snapshot without a record of the root is refused like one without the root', () => {
  const check = (kept) => () => checkSnapshotDocumentRoots('places', { files: {}, collection_documents: kept }, [ROOT]);
  for (const kept of [undefined, {}, { [ROOT]: {} }, { [ROOT]: { 'readme.md': 'sha256:0' } }]) {
    assert.throws(check(kept), { code: 'COLLECTION_NEEDS_SYNC', message: /does not hold the documents of/ });
  }
  assert.doesNotThrow(check({ [ROOT]: { 'lake/en.md': 'sha256:0' } }));
});

test('code without the collection goes live only after its folder left the content', T, async () => {
  const site = await placesSite(CODE, files(2));
  try {
    done(await site.publisher.publish({ pages: ['about'], requestedBy: 'test' }));
    const by = { requestedBy: 'test' };
    const old = (await site.json(`site-releases/${(await site.json('refs/live.json')).site_release}.json`))
      .code_release;
    await writeCode(site.workspace, { model: MODEL, config: collection() });
    await site.workspace.commit('a table instead');
    const { codeRelease } = await site.publisher.prepareCode(by);
    const left = /no longer has the collection "events", and place-records still holds its private documents/;
    refused(await site.publisher.promoteCode({ ...by, codeRelease }), 'COLLECTION_DOCUMENTS_LEFT', left);
    await rename(site.workspace.file(`content/${ROOT}`), site.workspace.file(ROOT));
    done(await site.publisher.promoteCode({ ...by, codeRelease }));
    done(await site.publisher.rollbackCode({ ...by, to: old }));
  } finally {
    await site.close();
  }
});

test('opening the content, a folder in its place and a sync refuse the code without the setting', T, async () => {
  const site = await placesSite(CODE, files(2));
  try {
    const off = { code: 'COLLECTION_DOCUMENTS_OFF' };
    const config = configured(site, undefined);
    await assert.rejects(openSiteContentRoot(config), off);
    await assert.rejects(contentFolderRoot(config, site.workspace.file('content')), off);
    const sync = collectionSyncOptions({ ...config, missingCredentials: [] });
    assert.match(await sync.documentsProblem(), /reads private documents/);
    const opened = await openSiteContentRoot(configured(site, true));
    assert.equal(opened.mapper(`${ROOT}/place-1/en.md`).kind, 'ignore');
    assert.equal(opened.mapper('about.md'), null);
  } finally {
    await site.close();
  }
});

test('a site whose collections read tables opens as before, also with a file that is refused', T, async () => {
  const site = await entitySite({ pages: PAGES, code: { model: MODEL, config: collection() } });
  try {
    const config = configured(site, undefined);
    assert.equal((await siteDocumentRoots(config)).size, 0);
    await site.workspace.write('collections/events.json', '{ "from": {');
    assert.equal((await siteDocumentRoots(config)).size, 0, 'the release of the code says what is wrong');
    await site.workspace.write('collections/events.json', '{ "from": { "documents": ');
    await assert.rejects(siteDocumentRoots(config), { code: 'COLLECTION_CONFIG_INVALID' });
  } finally {
    await site.close();
  }
});

test('dev leaves the documents out, whatever the setting says, and while the file is being edited', T, async () => {
  const site = await placesSite(CODE, { ...files(2), [`content/${ROOT}/draft.md`]: asPage('draft') });
  try {
    const { cwd } = site.workspace;
    const options = { cwd, contentRoot: site.workspace.file('content'), media: undefined, pictures: null, log() {} };
    const dev = createDevSite({ ...options, assetSource: null, collections: null, keep: false });
    const ids = async () => (await dev.current()).site.pages.map(({ id }) => id).sort();
    const pages = await ids();
    assert.ok(pages.includes('about') && !pages.includes('draft'), pages.join());
    await site.workspace.write('collections/events.json', '{ "from": { "documents": ');
    assert.deepEqual(await ids(), pages, 'the roots read last');
    const edited = editedDocumentRoots(cwd);
    assert.equal((await edited()).size, 0, 'nothing was read yet');
  } finally {
    await site.close();
  }
});

test('several sources: the folder of the second one is private too, and must be there', T, async () => {
  const site = await placesSite(CODE, {
    'places/town.md': page('town', 'A town.').replace('path: /town', 'path: /places/town'),
    [`places/${ROOT}/lake/en.md`]: asPage('lake'),
    [`places/${ROOT}/lake/fr.md`]: french('Lac'),
    ...files(1),
  });
  try {
    const sources = [
      {
        id: 'content',
        plugin: 'local-markdown',
        owns: ['=/', '/guide', '/about', '/help', '/questions'],
        settings: { root: './content' },
      },
      { id: 'places', plugin: 'local-markdown', owns: ['/places'], settings: { root: './places' } },
    ];
    const config = makeSite({ dir: site.workspace.cwd, sources });
    const roots = new Map([...documentRoots(placesCode({ source: 'places' })), ['content', [ROOT]]]);
    const options = { registry: null, persistIdentity: false, publishedPages: NO_PUBLISHED, documentRoots: roots };
    const opened = await resolveContentRoot(config, options);
    const pages = [...opened.pages.keys()];
    assert.ok(pages.some((id) => id.startsWith('town')) && !pages.some((id) => id.startsWith('lake')), pages.join());
    await opened.dispose();
    await rename(site.workspace.file(`places/${ROOT}`), site.workspace.file('places/records'));
    await assert.rejects(resolveContentRoot(config, options), { code: 'COLLECTION_DOCUMENTS_MISSING' });
  } finally {
    await site.close();
  }
});

test('a page shows a picture beside a document as little as one beside a table', T, async () => {
  const model = structuredClone(PLACE_MODEL);
  model.fields.push({ name: 'photo', type: 'file', public: true }, { name: 'alt', type: 'string', public: true });
  model.display = { image: 'photo', alt: 'alt' };
  const config = placesConfig();
  Object.assign(config.from.documents.metadata, { photo: 'photo', alt: 'alt' });
  const document = english('Lake').replace('meters: 1', 'meters: 1\nphoto: lake.jpg\nalt: A lake');
  const more = { [`content/${ROOT}/lake/en.md`]: document, [`content/${ROOT}/lake/fr.md`]: french('Lac') };
  const site = await entitySite({ code: { model, config }, pages: { guide: 'See `events:lake`.' }, files: more });
  try {
    const result = await site.publisher.publish({ pages: ['guide'], requestedBy: 'test' });
    assert.equal(codeOf(result), 'PUBLISH_CONTENT_INVALID');
    assert.match(JSON.stringify(result), /ENTITY_FILE_UNSUPPORTED/);
  } finally {
    await site.close();
  }
});
