// Pictures of the media catalog in the records of a lookup (docs/contracts/releases-delivery.md §3.10): names at any
// depth become public files, in the reviewed version and in the one that goes live; the origin delivers them, also those
// of earlier versions; and what happens when an item changes, goes, or never was.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { lookupMediaKeys, parseLookupVersion } from '@foliwake/release-formats/lookups';

import { createMemoryStore } from '../../dist/store/memory.js';
import { catalogEditor, picture } from '../catalog/asset-site.js';
import { done, lookupSite, recipe, recipesCollection, T } from './lookup-site.js';
import { by, preparedCode, previewed, promote, publish, published } from './publishing.js';
import { errorOf, served } from './serving.js';

const RED = { r: 200, g: 10, b: 10 };
const BLUE = { r: 10, g: 10, b: 200 };
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><path d="M0 0h40v40H0z"/></svg>');
const ADDRESS = /^\/media\/[0-9a-f]{64}\.(png|svg)$/;

/** A name alone in a text field, and names at two depths of a JSON field. */
const SOUP = recipe('soup', 'Soup', {
  kitchen: 'home',
  tags: {
    photo: 'asset:dishes/soup',
    signs: [{ code: '6.9', asset: 'asset:signs/hot', more: { asset: 'asset:signs/hot' } }],
  },
});
const BREAD = recipe('bread', 'Bread');

const withSvg = async (editor) => editor.createFile('signs/hot', SVG, { kind: 'image', ext: 'svg', class: 'private' });

/** A site with a catalog over its store; counts how often the catalog is read. */
async function pictureSite(t, { rows = [SOUP, BREAD], svg = withSvg, publisher = {}, ...options } = {}) {
  const store = createMemoryStore();
  const editor = catalogEditor(store);
  const items = { soup: await editor.create('dishes/soup', await picture(900, 600, RED)), sign: await svg(editor) };
  const reads = { catalog: 0 };
  const read = () => {
    reads.catalog += 1;
    return editor.catalog.read();
  };
  const assets = { catalog: { read }, names: () => async () => null, maxBytes: 20 * 1024 * 1024 };
  const site = await lookupSite({ rows, store, options: { assets, ...publisher }, ...options });
  t.after(() => site.close());
  return Object.assign(site, { editor, items, reads });
}

const tagsOf = async (site, version) => (await site.records(version, 'en')).soup.tags;

test(
  'a name in a field or deep in a JSON value becomes its public files, and the origin delivers them',
  T,
  async (t) => {
    const site = await pictureSite(t);
    const { version } = await published(site);
    const tags = await tagsOf(site, version);
    assert.match(tags.photo.src, ADDRESS);
    assert.deepEqual([tags.photo.type, tags.photo.width, tags.photo.height], ['image/png', 900, 600]);
    const widths = tags.photo.srcset.map(({ width }) => width);
    assert.ok(widths.length > 1 && widths.at(-1) === 900, String(widths));
    assert.equal(tags.photo.srcset.at(-1).src, tags.photo.src);
    const [sign] = tags.signs;
    assert.equal(sign.code, '6.9');
    assert.deepEqual(sign.more.asset, sign.asset);
    const { src, ...facts } = sign.asset;
    assert.match(src, /\.svg$/);
    assert.deepEqual(facts, { srcset: [], type: 'image/svg+xml', width: 40, height: 40 });
    assert.deepEqual(
      (await site.records(version, 'en')).bread.tags,
      ['warm', 'quick'],
      'other values stay as they are',
    );

    for (const channel of ['live', 'preview']) {
      await served(
        site.store,
        async (get) => {
          for (const address of [src, ...tags.photo.srcset.map((item) => item.src)]) {
            const file = await get(address);
            assert.equal(file.status, 200, `${channel} ${address}`);
          }
          const svg = await get(src);
          assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
          assert.match(svg.headers.get('content-security-policy'), /sandbox/);
          assert.equal((await get(`/media/${'0'.repeat(64)}.png`)).status, 404);
        },
        { channel },
      );
    }
    const stored = JSON.stringify(await site.stored());
    assert.ok(!stored.includes('private/'), 'no address of an original');
  },
);

test(
  'a new version of an item waits for a preview; the earlier version of the lookup keeps its picture',
  T,
  async (t) => {
    const site = await pictureSite(t);
    const one = await published(site);
    const before = await tagsOf(site, one.version);
    await site.editor.replace(site.items.soup, await picture(900, 600, BLUE));
    assert.equal((await site.entry('live')).version, one.version);
    const two = await published(site);
    const after = await tagsOf(site, two.version);
    assert.notEqual(after.photo.src, before.photo.src);
    assert.deepEqual(after.signs, before.signs);
    assert.equal(two.source, one.source, 'the records of the source did not change');
    await served(site.store, async (get) => {
      for (const { src } of [before.photo, after.photo]) assert.equal((await get(src)).status, 200);
    });
  },
);

test('publication, new code and recovery make the reviewed pictures again without asking the catalog', T, async (t) => {
  const site = await pictureSite(t);
  const preview = await previewed(site);
  const reviewed = await site.entry('preview');
  await site.editor.replace(site.items.soup, await picture(900, 600, BLUE));
  await site.editor.trash(site.items.sign);
  const { catalog } = site.reads;
  done(await publish(site, preview));
  assert.equal((await site.entry('live')).version, reviewed.version);
  const fields = ['tags', 'title'];
  done(await promote(site, await preparedCode(site, { 'collections/recipes.json': recipesCollection({ fields }) })));
  const live = await site.entry('live');
  assert.notEqual(live.version, reviewed.version);
  assert.deepEqual(await tagsOf(site, live.version), await tagsOf(site, reviewed.version));
  assert.equal(site.reads.catalog, catalog);
});

test('the same pictures are neither read nor made again by the next preview', T, async (t) => {
  const site = await pictureSite(t);
  await previewed(site);
  const { version } = await site.entry('preview');
  const get = site.store.get.bind(site.store);
  const read = [];
  site.store.get = async (key, ...more) => {
    if (key.startsWith('private/') || key.startsWith('media/')) read.push(key);
    return get(key, ...more);
  };
  await previewed(site, [SOUP, recipe('bread', 'Other bread')]);
  assert.notEqual((await site.entry('preview')).version, version);
  assert.deepEqual(read, []);
});

test('a name that leads nowhere, an item in the trash and a file refuse the lookup, and say where', T, async (t) => {
  const site = await pictureSite(t);
  const live = await published(site);
  const named = { ...by, pages: [], collections: ['recipes'] };
  const refusedWith = async (name, pattern) => {
    await site.writeRecipes([recipe('soup', 'Soup', { tags: [{ deep: name }] })]);
    const refused = await site.publisher.preview(named);
    assert.equal(refused.code, 'PUBLISH_LOOKUP_REFUSED', JSON.stringify(refused));
    assert.match(refused.message, /record "soup" of "home", field "tags": /);
    assert.match(refused.message, pattern);
  };
  await refusedWith('asset:dishes/soop', /Did you mean `asset:dishes\/soup`/);
  await refusedWith('asset:Bad Name', /is not a reference to the media catalog/);
  await site.editor.createFile('docs/menu', Buffer.from('a,b\n'), { kind: 'text', ext: 'csv' });
  await refusedWith('asset:docs/menu', /an image is needed here/);
  await site.editor.trash(site.items.soup);
  await refusedWith('asset:dishes/soup', /is in the trash/);
  const full = await site.publisher.preview(by);
  done(full);
  assert.equal((await site.entry('preview')).version, live.version, 'a full preview keeps what live has');
});

test('a picture that is gone from the store stops the live write, and nothing goes live', T, async (t) => {
  const site = await pictureSite(t);
  const preview = await previewed(site);
  const before = await site.entry('live');
  const { version: id } = await site.entry('preview');
  const [key] = lookupMediaKeys((await site.version(id)).media);
  const head = site.store.head.bind(site.store);
  site.store.head = async (asked) => (asked === key ? { status: 'missing' } : head(asked));
  const refused = await publish(site, preview);
  assert.equal(refused.code, 'PUBLISH_LOOKUP_DAMAGED', JSON.stringify(refused));
  assert.deepEqual(await site.entry('live'), before);
});

test('with every object verified, other bytes under the name of a picture stop the live write', T, async (t) => {
  const site = await pictureSite(t, { publisher: { verifyExisting: true } });
  const preview = await previewed(site);
  const { version: id } = await site.entry('preview');
  const [key] = lookupMediaKeys((await site.version(id)).media);
  const get = site.store.get.bind(site.store);
  const other = { status: 'ok', body: Buffer.from('other'), token: null };
  site.store.get = async (asked, ...more) => (asked === key ? other : get(asked, ...more));
  const refused = await publish(site, preview);
  assert.equal(refused.code, 'PUBLISH_LOOKUP_DAMAGED', JSON.stringify(refused));
});

test('a public file that went is made again by the next preview', T, async (t) => {
  const site = await pictureSite(t);
  await previewed(site);
  const { version: id } = await site.entry('preview');
  const [key] = lookupMediaKeys((await site.version(id)).media);
  const head = site.store.head.bind(site.store);
  const put = site.store.putCreateOnly.bind(site.store);
  const sent = [];
  site.store.head = async (asked) => (asked === key && sent.length === 0 ? { status: 'missing' } : head(asked));
  site.store.putCreateOnly = async (asked, ...more) => {
    if (asked === key) sent.push(asked);
    return put(asked, ...more);
  };
  await previewed(site);
  assert.deepEqual(sent, [key]);
  assert.equal((await site.entry('preview')).version, id);
});

test('another CDN gives other addresses at the next preview, and one file is stored', T, async (t) => {
  const site = await pictureSite(t);
  const addressesWith = async (cdnBase) => {
    await site.reopen({ imageResize: { by: 'cdn', cdnBase } });
    const { photo, signs } = await tagsOf(site, (await published(site)).version);
    assert.match(photo.src, ADDRESS);
    assert.deepEqual(signs[0].asset.srcset, []);
    return photo.srcset.map(({ src }) => src);
  };
  for (const base of ['https://one.example', 'https://two.example']) {
    const addresses = await addressesWith(base);
    assert.ok(addresses.length > 1 && addresses.every((src) => src.startsWith(`${base}/cdn-cgi/image/`)), addresses[0]);
  }
});

test('a picture published after a migration was prepared is not undone by it', T, async (t) => {
  const site = await pictureSite(t);
  await published(site);
  const without = recipesCollection({}, (collection) => ({ ...collection, outputs: undefined }));
  const codeRelease = await preparedCode(site, { 'collections/recipes.json': without });
  const other = await site.another();
  t.after(() => other.close());
  await site.editor.replace(site.items.soup, await picture(900, 600, BLUE));
  const newer = await previewed(site);
  const act = { now: null };
  const beforeCas = async () => {
    const { now } = act;
    act.now = null;
    await now?.();
  };
  await site.reopen({ hooks: { beforeCas } });
  act.now = async () => {
    const migration = await other.prepareMigration({ ...by, codeRelease, add: ['help'] });
    done(migration);
    act.migration = migration.siteRelease;
  };
  done(await publish(site, newer));
  const live = await site.entry('live');
  const late = await site.publisher.commitMigration({ ...by, preview: act.migration });
  assert.equal(late.code, 'PUBLISH_SUPERSEDED', JSON.stringify(late));
  assert.deepEqual(await site.entry('live'), live);
});

test('an earlier version that cannot be read does not hide the pictures of the current one', T, async (t) => {
  const site = await pictureSite(t);
  const one = await published(site);
  await site.editor.replace(site.items.soup, await picture(900, 600, BLUE));
  const { photo: before } = await tagsOf(site, one.version);
  const two = await published(site);
  const { photo } = await tagsOf(site, two.version);
  const get = site.store.get.bind(site.store);
  const gone = `lookups/versions/${one.version.slice('cp_'.length)}.json`;
  site.store.get = async (key, ...more) => (key === gone ? { status: 'missing' } : get(key, ...more));
  await served(site.store, async (request) => {
    assert.equal((await request(before.src)).status, 503, 'the earlier one is looked for in all of the history');
    assert.equal((await request(photo.src)).status, 200);
    assert.equal((await request(before.src)).status, 503);
  });
});

test('a picture published beside new code is not undone by what was reviewed before it', T, async (t) => {
  const site = await pictureSite(t);
  const one = await published(site);
  const codeRelease = await preparedCode(site, { 'styles/site.css': 'body { color: black }\n' });
  const migration = await site.publisher.prepareMigration({
    ...by,
    codeRelease,
    add: ['help'],
    collections: ['recipes'],
  });
  done(migration);
  const other = await site.another();
  t.after(() => other.close());
  await site.editor.replace(site.items.soup, await picture(900, 600, BLUE));
  const act = { now: null };
  const beforeCas = async () => {
    const { now } = act;
    act.now = null;
    await now?.();
  };
  await site.reopen({ hooks: { beforeCas } });
  act.now = async () => {
    const newer = await other.preview(by);
    done(newer);
    done(await publish({ publisher: other }, newer.siteRelease));
    done(await other.prepareCode(by)); // so that this publisher knows where the code is from
    done(await other.promoteCode({ ...by, codeRelease }));
  };
  const late = await publish(site, migration.siteRelease, { pages: ['help'] });
  assert.equal(act.now, null, JSON.stringify(late));
  const live = await site.entry('live');
  assert.equal(late.code, 'PUBLISH_CONFLICT', JSON.stringify(late));
  assert.notEqual((await tagsOf(site, live.version)).photo.src, (await tagsOf(site, one.version)).photo.src);
});

test('a lookup version that cannot be read takes its pictures away, and nothing else of the site', T, async (t) => {
  const site = await pictureSite(t, { files: { 'styles/site.css': 'body { color: black }\n' } });
  done(await publish(site, await previewed(site), { pages: ['help'] }));
  const { version } = await site.entry('live');
  const { photo } = await tagsOf(site, version);
  const { code_release: code } = await site.release('live');
  const get = site.store.get.bind(site.store);
  let asked = 0;
  site.store.get = async (key, ...more) => {
    if (!key.startsWith('lookups/versions/')) return get(key, ...more);
    asked += 1;
    return { status: 'missing' };
  };
  await served(site.store, async (request) => {
    assert.equal((await request('/help')).status, 200);
    assert.equal((await request(`/code/${code}/styles/site.css`)).status, 200);
    assert.equal(asked, 0, 'pages and code never ask for it');
    assert.equal((await request(photo.src)).status, 503);
  });
});

test(
  'code that shows a field with pictures for the first time needs the collection previewed by name',
  T,
  async (t) => {
    const site = await pictureSite(t, { code: { collection: recipesCollection({ fields: ['title'] }) } });
    await published(site);
    const code = await preparedCode(site, {
      'collections/recipes.json': recipesCollection({ fields: ['tags', 'title'] }),
    });
    const refused = await promote(site, code);
    assert.equal(refused.code, 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(refused));
    const names = { collections: ['recipes'] };
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease: code, add: ['help'], ...names });
    done(migration);
    done(await site.publisher.commitMigration({ ...by, preview: migration.siteRelease, ...names }));
    assert.match((await tagsOf(site, (await site.entry('live')).version)).photo.src, ADDRESS);
  },
);

test('a site without a catalog refuses names, and serves lookups without any as before', T, async (t) => {
  const site = await lookupSite({ rows: [SOUP] });
  t.after(() => site.close());
  const refused = await site.publisher.preview({ ...by, pages: [], collections: ['recipes'] });
  assert.match(refused.message, /this site has no media catalog/);
  await site.writeRecipes([BREAD]);
  const { version } = await published(site);
  assert.deepEqual((await site.version(version)).media, []);
  await served(site.store, async (get) => {
    assert.deepEqual(errorOf(await get(`/data/recipes/${version}/en/home/soup.json`)), [404, 'unknown_key']);
  });
});

test('the parser takes only whole pictures, each name once and sorted', T, async (t) => {
  const site = await pictureSite(t);
  const { version: id } = await published(site);
  const version = await site.version(id);
  const parse = (value) => parseLookupVersion(Buffer.from(JSON.stringify(value)));
  assert.deepEqual(parse(version), version);
  const damages = [
    (v) => v.media.reverse(),
    (v) => v.media.push(v.media[1]),
    (v) => (v.media[0].picture.src = '/private/x.png'),
    (v) => (v.media[0].picture.src = 'https://other.example/media/x.png'),
    (v) => (v.media[0].picture.width = 0),
    (v) => (v.media[0].picture.more = 1),
    (v) => (v.media[0].picture.srcset[0].src = 'javascript:x'),
    (v) => (v.media[0].version = 'as_x'),
  ];
  for (const damage of damages) {
    const value = structuredClone(version);
    damage(value);
    assert.equal(parse(value), null, damage.toString());
  }
});
