// Pages that name pictures of the media catalog, up to a preview (docs/contracts/media-catalog.md §6, §7): the binding
// and its uses record, the values a page takes, what a private original never becomes, when versions are bound, and that
// nothing goes live with them yet.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { LocalAssets, objectKeyOf, ownAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { readEvidence } from '../../dist/bindings/evidence.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { ORIGINAL_FAULTS, T, assetSite, codeOf, done, faultyStore, picture, previewed } from './asset-site.js';

const RED = { r: 200, g: 10, b: 10 };
const BLUE = { r: 10, g: 10, b: 200 };

let site;
let arm;
let map;
before(async () => {
  site = await assetSite({ pages: { plain: 'No pictures.' } });
  arm = await site.editor.create('signals/arm-left', await picture(1000, 40, RED), { en: 'An arm.', ru: 'Рука.' });
  map = await site.editor.create('maps/old-town', await picture(60, 40, BLUE));
});
after(() => site?.close());

test('a page without references reads no catalog and has no binding', T, async () => {
  await previewed(site);
  const { plain } = await site.entries('preview');
  assert.equal(site.reads.catalog, 0);
  assert.equal('assets' in plain.metadata, false);
});

test(
  'a binding: versions, uses in document order, values taken, variants listed and the original never',
  T,
  async () => {
    const body = [
      '![](asset:signals/arm-left)',
      '```component\nname: hero\ntitle: Hero\nimage:\n  src: asset:maps/old-town\n  alt: A map.\n```',
      `Text with ![Mine](asset:~${arm}) inside.`,
      '![ ](asset:maps/old-town)',
    ].join('\n\n');
    await site.write('signs', body, 'image: asset:maps/old-town\n');
    await previewed(site);
    const { signs } = await site.entries('preview');
    const { assets } = signs.metadata;
    assert.deepEqual(Object.keys(assets.versions), [`${arm}@1`, `${map}@1`].sort());
    const at = (n, item, as, took = {}) => ({ occ: n, as: `asset:${as}`, use: 'image', to: `${item}@1`, took });
    assert.deepEqual(await site.uses(signs), [
      at('front:image', map, 'maps/old-town'),
      at('body:image:1', arm, 'signals/arm-left', { alt: 'An arm.' }),
      at('block:1:image-src', map, 'maps/old-town'),
      at('body:image:2', arm, `~${arm}`),
      at('body:image:3', map, 'maps/old-town'),
    ]);
    const html = await site.body(signs);
    assert.match(html, /alt="An arm\."/);
    assert.match(html, /alt="Mine"/);
    assert.match(signs.metadata.image, /^\/media\/[0-9a-f]{64}\.png$/);
    assert.ok(signs.media.length >= 3, 'the variants of both pictures');
    assert.ok(signs.media.every((key) => key.startsWith('media/')));
    const originals = Object.values(assets.versions).map(objectKeyOf);
    assert.ok(originals.every((key) => key.startsWith('private/') && !JSON.stringify(signs.media).includes(key)));
    assert.equal('files' in signs.metadata, false);
    assert.doesNotMatch(html, /private\//);
  },
);

test('a reference written with escapes and by definition is one like any other', T, async () => {
  await site.write('escaped', '![x](asset&#58;maps/old-town) ![y][m]\n\n[m]: asset:maps/old-town');
  await previewed(site);
  const { escaped } = await site.entries('preview');
  assert.deepEqual(
    (await site.uses(escaped)).map(({ occ, as }) => [occ, as]),
    [
      ['body:image:1', 'asset:maps/old-town'],
      ['body:image:2', 'asset:maps/old-town'],
    ],
  );
});

test('the alt text is that of the page language', T, async () => {
  await site.write('russian', '![](asset:signals/arm-left)', 'lang: ru\n');
  await previewed(site);
  const { russian } = await site.entries('preview');
  assert.deepEqual((await site.uses(russian))[0].took, { alt: 'Рука.' });
});

test('the preview evidence names the bound versions', T, async () => {
  const release = await previewed(site);
  const { russian } = await site.entries('preview');
  const evidence = await readEvidence(site.store, release);
  assert.deepEqual(evidence.russian.assets, {
    [`${arm}@1`]: { version: russian.metadata.assets.versions[`${arm}@1`] },
  });
});

test('a picture without a description anywhere is a warning that names both places to add one', T, async () => {
  const link = { kind: 'server', server: ownAssets({ catalog: site.editor.catalog, maxBytes: 1e6, suggest: true }) };
  const contentRoot = site.workspace.file('content');
  await site.write('undescribed', '![](asset:maps/old-town)');
  const assets = new LocalAssets({ source: async () => link });
  const built = await buildSite({ cwd: site.workspace.cwd, contentRoot, assets });
  const [problem] = built.pages.find(({ id }) => id === 'undescribed').diagnostics;
  assert.equal(problem.code, 'CONTENT_IMAGE_ALT_MISSING');
  assert.match(problem.fix, /in the media catalog.*or describe it here/);
});

test('one catalog read per preparation', T, async () => {
  const before = site.reads.catalog;
  await previewed(site);
  assert.equal(site.reads.catalog, before + 1);
});

const CHANGES = {
  'a replaced picture': { change: async () => site.editor.replace(arm, await picture(30, 30, BLUE)), changes: true },
  'an edited alt text it took': { change: () => site.editor.editAlt(arm, { en: 'An arm bent.' }), changes: true },
  'a tag': { change: () => site.editor.tag(arm, ['signals']), changes: false },
  'a move, which leaves an alias': { change: () => site.editor.move(arm, 'signals/left'), changes: false },
};
for (const [name, { change, changes }] of Object.entries(CHANGES)) {
  test(`${name} ${changes ? 'changes' : 'does not change'} the next preview, never the source digest`, T, async () => {
    await site.write('watched', '![](asset:signals/arm-left)');
    await previewed(site);
    const { watched: earlier } = await site.entries('preview');
    await change();
    await previewed(site);
    const { watched: now } = await site.entries('preview');
    assert.equal(now.source_digest, earlier.source_digest);
    assert.equal(JSON.stringify(now) !== JSON.stringify(earlier), changes);
  });
}

test('a selected preview keeps the versions of the other pages', T, async () => {
  await site.write('one', '![One](asset:maps/old-town)');
  await site.write('two', '![Two](asset:maps/old-town)');
  await previewed(site);
  await site.editor.replace(map, await picture(31, 31, RED));
  await previewed(site, ['two']);
  const { one, two } = await site.entries('preview');
  assert.deepEqual(Object.keys(one.metadata.assets.versions), [`${map}@1`]);
  assert.deepEqual(Object.keys(two.metadata.assets.versions), [`${map}@2`]);
});

test('nothing goes live with a picture of the catalog yet; other pages do', T, async () => {
  const preview = await previewed(site);
  for (const expect of [undefined, { preview }]) {
    const refused = await site.publisher.publish({ pages: ['one'], requestedBy: 'test', expect });
    assert.equal(codeOf(refused), 'PUBLISH_ASSETS_UNSUPPORTED', JSON.stringify(refused));
  }
  const published = await site.publisher.publish({ pages: ['plain'], requestedBy: 'test', expect: { preview } });
  done(published);
  assert.deepEqual(Object.keys(await site.entries('live')), ['plain']);
});

for (const [fault, value] of Object.entries(ORIGINAL_FAULTS)) {
  for (const kept of [false, true]) {
    test(`an original with ${fault}, ${kept ? 'a copy kept' : 'no copy kept'}: the preview is refused`, T, async () => {
      const { store, faults } = faultyStore(createMemoryStore());
      const own = await assetSite({ pages: { signs: '![x](asset:signs/arm)' }, store });
      try {
        const item = await own.editor.create('signs/arm', await picture(33, 33, RED));
        const before = kept ? await previewed(own) : null;
        const [version] = (await own.editor.itemOf(item)).versions;
        faults.set(objectKeyOf(version), value);
        const refused = await own.publisher.preview({ requestedBy: 'test' });
        assert.equal(codeOf(refused), 'PUBLISH_BINDING_UNAVAILABLE', JSON.stringify(refused));
        assert.doesNotMatch(JSON.stringify(refused), new RegExp(`private/|secret|${version.sha256}`));
        assert.equal((await own.json('refs/preview.json'))?.site_release ?? null, before);
      } finally {
        await own.close();
      }
    });
  }
}

/** A store that answers for uses records of pictures only as `answers` says. */
function withUploads(store, answers) {
  return new Proxy(store, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      const own = answers[property];
      return (key, ...rest) =>
        own !== undefined && /assets\/uses\//.test(key) ? own(key) : value.call(target, key, ...rest);
    },
  });
}
const failing = (key) => {
  throw new StoreError('unavailable', `secret endpoint: PUT ${key} failed`);
};
const OTHER = Buffer.from('other');
const UPLOADS = {
  fails: { putCreateOnly: failing },
  'finds other bytes there': {
    putCreateOnly: async () => ({ status: 'exists' }),
    get: async () => ({ status: 'ok', body: OTHER, token: 'x' }),
    head: async () => ({ status: 'ok', size: OTHER.length, contentType: null }),
  },
};
for (const [how, answers] of Object.entries(UPLOADS)) {
  test(`an upload of a uses record that ${how}: neither the store nor its key is told`, T, async () => {
    const own = await assetSite({
      pages: { signs: '![x](asset:signs/arm)' },
      store: withUploads(createMemoryStore(), answers),
    });
    try {
      await own.editor.create('signs/arm', await picture(33, 33, RED));
      const refused = await own.publisher.preview({ requestedBy: 'test' });
      assert.equal(codeOf(refused), 'PUBLISH_STORE_FAILED', JSON.stringify(refused));
      const told = JSON.stringify([refused, await own.publisher.status()]);
      assert.doesNotMatch(told, /bindings\/v1|assets\/uses|secret|Immutable key/);
    } finally {
      await own.close();
    }
  });
}
