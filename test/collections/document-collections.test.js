import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';

import {
  checkCollectionSite,
  columnRequests,
  derive,
  parseCollection,
  parseModel,
  project,
  readDocumentRows,
  readTable,
} from '@foliwake/tabular-core';
import { startOrigin } from '@foliwake/origin/server';
import { parseCollectionMarkdown } from '../../dist/collections/document-markdown.js';
import { collectDocumentRows } from '../../dist/collections/document-records.js';
import { documentRoots } from '../../dist/collections/document-roots.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { makeSite, NO_PUBLISHED } from '../sources/helpers.js';
import { liveSitemap } from '../publish/sitemap-site.js';
import { codeOf, done, entitySite, previewed, publishReviewed, T } from './entity-site.js';

const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'name', type: 'string', required: true, public: true, localized: true },
    { name: 'elevation', type: 'int', required: true, public: true },
    { name: 'open', type: 'bool' },
    { name: 'staff_note', type: 'markdown', localized: true },
    { name: 'original_id', type: 'string' },
    { name: 'original_path', type: 'string' },
    { name: 'original_title', type: 'string' },
  ],
  display: { label: 'name' },
};
const CONFIG = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: {
    path: 'place-records',
    documents: {
      languages: ['en', 'fr'],
      primaryLanguage: 'en',
      headingStyle: 'atx',
      metadata: { elevation: 'meters', original_id: 'id', original_path: 'path', original_title: 'title' },
      sections: { name: { en: { heading: 'Name', depth: 1 }, fr: 'Nom' }, staff_note: { en: 'Staff' } },
      ignoreHeadings: { en: ['Details', { heading: 'Name', depth: 3, allowContent: true }] },
      defaults: { open: true },
    },
  },
  fields: { elevation: '/facts/elevation' },
  rows: { when: { field: 'open', equals: true } },
};
const PRIVATE = 'discrete-archive-canary';
const english = `---\nmeters: 304\nid: plausible-page\npath: /unpublished-place\ntitle: A perfectly valid page\n---\n\n# Name\n\nStone Bridge\n\n## Details\n\n### Name\n\nInternal alternate name.\n\n## Staff\n\n${PRIVATE}\n---\n`;
const french = '# Nom\n\nPont de Pierre\n';
const input = [
  { path: 'stone-bridge/en.md', markdown: english },
  { path: 'stone-bridge/fr.md', markdown: french },
];
const model = parseModel('event', JSON.stringify(MODEL));
const collection = parseCollection('events', JSON.stringify(CONFIG));
const code = checkCollectionSite([model], [collection]);
const edited = (index, change) =>
  input.map((file, i) => (i === index ? { ...file, markdown: change(file.markdown) } : file));

function makeDerived(files) {
  return derive(readDocumentRows(collectDocumentRows(files, model, collection), model, collection), model, collection);
}

test('a bilingual place document and JSON table produce one version and one public projection', () => {
  const expected = [
    {
      id: 'stone-bridge',
      name: { en: 'Stone Bridge', fr: 'Pont de Pierre' },
      facts: { elevation: 304 },
      open: true,
      staff_note: { en: `${PRIVATE}\n---` },
      original_id: 'plausible-page',
      original_path: '/unpublished-place',
      original_title: 'A perfectly valid page',
    },
  ];
  const tableConfig = parseCollection('events', JSON.stringify({ ...CONFIG, from: { path: 'places.json' } }));
  const table = readTable(Buffer.from(JSON.stringify(expected)), 'json', columnRequests(model, tableConfig));
  const fromTable = derive(table, model, tableConfig);
  const fromDocs = makeDerived([...input].reverse());
  assert.deepEqual(fromDocs.version, fromTable.version);
  assert.notEqual(fromDocs.mapping, fromTable.mapping);
  const [row] = fromDocs.version.blobs.rows;
  assert.deepEqual(project(model, row, ['name', 'elevation'], { language: 'fr', defaultLanguage: 'en' }), {
    name: 'Pont de Pierre',
    elevation: 304,
  });
  assert.throws(() => project(model, row, ['staff_note'], { language: 'en', defaultLanguage: 'en' }), {
    code: 'COLLECTION_NOT_PUBLIC',
  });
  const changed = makeDerived(edited(1, (text) => text.replace('Pont de Pierre', 'Pont de Granit')));
  assert.notEqual(changed.version.id, fromDocs.version.id);
  assert.equal(changed.version.blobs.rows[0].name.en, 'Stone Bridge');
});

test('ambiguous, unknown, overridden, or incomplete documents fail before deriving a version', () => {
  const collect = (files) => collectDocumentRows(files, model, collection);
  assert.throws(() => collect([input[1]]), /stone-bridge\/en\.md:1: .*missing/);
  assert.throws(() => collect([...input, input[0]]), /en\.md:1: .*already exists/);
  assert.throws(
    () => collect(edited(1, (text) => `---\nmeters: 913\n---\n\n${text}`)),
    /fr\.md:1: translations cannot set shared/,
  );
  assert.throws(
    () => collect(edited(1, (text) => `${text}\n## Inconnu\n\nsecret`)),
    /fr\.md:5: heading does not match/,
  );
  assert.throws(() => collect(edited(1, (text) => `${text}\n## Nom\n\nPont`)), /fr\.md:5: more than one heading/);
  assert.throws(
    () => collect(edited(0, (text) => text.replace('## Details', '## Details\n\nThis text is unassigned.'))),
    /ignored heading contains/,
  );
  assert.throws(() => collect(edited(1, () => '# Nom\n')), /fr\.md:1: required field name/);
  assert.throws(
    () => collect(edited(0, (text) => text.replace('meters: 304', 'meters: 304\nmeters: 305'))),
    /en\.md:3: invalid or unsupported YAML/,
  );
  assert.equal(parseCollectionMarkdown(english, 'place.md').sections.at(-1).heading, PRIVATE);
  assert.equal(parseCollectionMarkdown(english, 'place.md', 'atx').sections.at(-1).body, `${PRIVATE}\n---`);

  const overlap = parseCollection(
    'other',
    JSON.stringify({
      ...CONFIG,
      from: { path: 'PLACE-RECORDS/other.csv' },
    }),
  );
  assert.throws(() => checkCollectionSite([model], [collection, overlap]), { code: 'COLLECTION_CONFIG_INVALID' });
});

test(
  'a working document folder previews and publishes its binding; invalid edits preserve live and rollback restores it',
  T,
  async () => {
    const site = await entitySite({
      code: { model: MODEL, config: CONFIG },
      options: { liveUrl: 'https://places.example' },
      pages: { places: 'See `events:stone-bridge`.', about: 'An ordinary Markdown page.' },
      files: {
        ...Object.fromEntries(input.map(({ path, markdown }) => [`content/place-records/${path}`, markdown])),
        'site.yaml': 'version: 1\nsitemap: true\n',
        'access.yaml': 'version: 1\nallow: ["/**"]\n',
        'query.yaml':
          'version: 1\nindices:\n  all:\n    include: ["/**"]\n    target: /all.json\n    properties: [title]\n',
      },
    });
    try {
      const folder = folderTables(site.workspace.file('content'));
      const direct = derive(await folder.read(collection, model), model, collection);
      assert.equal(direct.version.id, makeDerived(input).version.id);
      const preview1 = await previewed(site);
      assert.equal(await site.preview('plausible-page'), null);
      assert.ok(await site.preview('about'));
      done(await publishReviewed(site, ['places', 'about'], preview1));
      assert.equal(await site.live('plausible-page'), null);
      const first = await site.live('places');
      const firstRef = await site.json('refs/live.json');
      assert.equal(first.metadata.entities.versions.events, direct.version.id);
      assert.match(await site.body(first), />Stone Bridge<\/span>/);
      assert.doesNotMatch(await site.body(first), new RegExp(PRIVATE));
      assert.deepEqual((await liveSitemap(site.store)).urls, [
        'https://places.example/about',
        'https://places.example/places',
      ]);

      const origin = await startOrigin({ host: '127.0.0.1', port: 0, store: site.store, site: 'test', log() {} });
      try {
        const get = (route) => fetch(`http://127.0.0.1:${origin.address().port}${route}`);
        for (const route of [
          '/unpublished-place',
          '/unpublished-place.plain.html',
          '/place-records/stone-bridge/en.md',
        ]) {
          const result = await get(route);
          assert.equal(result.status, 404, route);
          assert.doesNotMatch(await result.text(), new RegExp(PRIVATE));
        }
        const index = await get('/all.json');
        assert.equal(index.status, 200);
        assert.doesNotMatch(await index.text(), /plausible-page|unpublished-place|discrete-archive-canary/);
      } finally {
        await new Promise((resolve) => origin.close(resolve));
      }

      await site.workspace.write(
        'content/place-records/stone-bridge/en.md',
        english.replace('Stone Bridge', 'Cedar Bridge'),
      );
      const preview2 = await previewed(site);
      done(await publishReviewed(site, ['places'], preview2));
      const second = await site.live('places');
      assert.notEqual(second.metadata.entities.versions.events, direct.version.id);
      assert.match(await site.body(second), />Cedar Bridge<\/span>/);

      await rm(site.workspace.file('content/place-records/stone-bridge/fr.md'));
      const refused = await site.publisher.publish({ pages: ['places'], requestedBy: 'test' });
      assert.equal(codeOf(refused), 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
      assert.deepEqual(await site.live('places'), second);
      done(await site.publisher.rollback({ to: firstRef.site_release, requestedBy: 'test' }));
      assert.deepEqual(await site.live('places'), first);
    } finally {
      await site.close();
    }
  },
);

test('document files with valid page metadata are excluded before combined source identity binding', T, async () => {
  const site = await entitySite({
    code: { model: MODEL, config: CONFIG },
    pages: { places: 'See `events:stone-bridge`.' },
    files: {
      ...Object.fromEntries(input.map(({ path, markdown }) => [`content/place-records/${path}`, markdown])),
      'guides/top.md': '---\nid: guided\npath: /guides/top\ntitle: An ordinary guide\n---\n\n# Guide\n',
    },
  });
  try {
    const config = makeSite({
      dir: site.workspace.cwd,
      sources: [
        {
          id: 'content',
          plugin: 'local-markdown',
          owns: ['=/', '/help', '/questions', '/places'],
          settings: { root: './content' },
        },
        { id: 'guides', plugin: 'local-markdown', owns: ['/guides'], settings: { root: './guides' } },
      ],
    });
    const root = await resolveContentRoot(config, {
      registry: null,
      persistIdentity: false,
      readInPlace: true,
      publishedPages: NO_PUBLISHED,
      documentRoots: documentRoots(code),
    });
    try {
      assert.equal(root.pages.size, 5);
      assert.equal(root.pages.has('plausible-page'), false);
      assert.equal(
        root.identity.bindings.some((binding) => binding.native_id === 'plausible-page'),
        false,
      );
      assert.ok(root.known.pages.every((file) => !file.includes('place-records')));
      const table = await folderTables(root.root, root.sourceRoots).read(collection, model);
      assert.equal(derive(table, model, collection).version.id, makeDerived(input).version.id);
    } finally {
      await root.dispose();
    }
  } finally {
    await site.close();
  }
});
