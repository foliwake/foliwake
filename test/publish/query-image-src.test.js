// The computed index property `image.src` (docs/contracts/releases-delivery.md §3.7): the URL of the page image as the
// pages of the same channel have it, on every path that builds an index.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { sheetEtag } from '@foliwake/origin/indexes';
import { parseQueryConfig } from '@foliwake/release-formats/query';
import { buildIndexes } from '../../dist/publish/indexes.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { T, done, picture, previewed } from '../catalog/asset-site.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open } from './helpers.js';
import {
  COLOURS,
  PICTURES,
  PREFIX,
  TARGET,
  TITLES,
  by,
  column,
  indexAt,
  pictureSite,
  preparedCode,
  publish,
  queryOf,
  recorded,
  releaseAt,
  releasedCode,
  siteYaml,
} from './query-image-site.js';

after(cleanupAll);

const MEDIA_URL = /^\/media\/[0-9a-f]{64}\.[a-z]+$/;
const ALL = ['cover', 'photo', 'plain'];

async function withSite(options, run) {
  const site = await pictureSite(options);
  try {
    await run(site);
  } finally {
    await site.close();
  }
}

test('a catalogue picture, a local picture and no picture; `image` stays the text of the author', T, async () => {
  await withSite({}, async (site) => {
    await publish(site, ALL);
    const urls = await column(site, 'live', 'image.src');
    assert.match(urls['/cover'], MEDIA_URL);
    assert.match(urls['/photo'], MEDIA_URL);
    assert.notEqual(urls['/cover'], urls['/photo']);
    assert.equal(urls['/plain'], '');
    assert.deepEqual(await column(site, 'live', 'image'), {
      '/cover': 'asset:garden/mulch',
      '/photo': './images/road.jpg',
      '/plain': '',
    });
    const entries = await recorded(site, 'live');
    assert.deepEqual([entries['/cover'], entries['/photo']], [urls['/cover'], urls['/photo']]);
    assert.equal((await indexAt(site, 'live')).extractor, 2);
    assert.equal((await indexAt(site, 'live', TITLES)).extractor, 1, 'an index without a computed property');
  });
});

test('an index without a computed property has the bytes, the digest and the ETag it had before', () => {
  const entry = (id, metadata) => ({
    page_id: id,
    body: `sha256:${'0'.repeat(64)}`,
    metadata: { title: null, description: null, components: [], ...metadata },
    media: [],
    source_digest: `sha256:${'1'.repeat(64)}`,
  });
  const fields = { image: 'asset:garden/mulch', tags: ['soil', 'beds'] };
  const entries = {
    '/': entry('home', { title: 'Home', lang: 'ru' }),
    '/mulch': entry('mulch', { title: 'Mulch', fields, image: `/media/${'a'.repeat(64)}.jpg` }),
  };
  const query =
    'version: 1\nindices:\n  pages:\n    include: ["/**"]\n    target: /pages.json\n' +
    '    properties: [id, title, description, lang, image, tags]\n';
  const { config } = parseQueryConfig(Buffer.from(query));
  const [index] = buildIndexes(entries, {
    config,
    shellLang: 'en',
    pictures: { channel: 'live', assetPrefix: PREFIX },
  }).indexes;
  // Written by the engine before it had computed properties.
  assert.equal(
    index.bytes.toString('utf8'),
    '{"columns":["path","id","title","description","lang","image","tags"],"extractor":1,' +
      '"rows":[["/","home","Home","","ru","",""],' +
      '["/mulch","mulch","Mulch","","en","asset:garden/mulch","[\\"soil\\",\\"beds\\"]"]],' +
      '"schema":"foliwake-index/1"}',
  );
  assert.equal(index.entry.digest, 'sha256:d6d8a44c7be136685d4fa1bed76dd854cfd45d8f3313489979fb5d2ee14e160d');
  assert.equal(
    sheetEtag(index.entry.digest, 0, 1000),
    '"q1-c310fdf540dcde99e7ec426a3a137a7f2b93e70a0c1cb6de8f5c4d9ce1e07d01"',
  );
});

test('a picture URL over the length of a cell refuses the build and names the index, the property and the page', () => {
  const { config } = parseQueryConfig(Buffer.from(PICTURES));
  const metadata = { title: 'Cover', description: null, components: [], image: `https://${'a'.repeat(1000)}` };
  const entries = { '/cover': { page_id: 'cover', metadata, media: [] } };
  assert.throws(
    () => buildIndexes(entries, { config, shellLang: 'en' }),
    (error) =>
      error.code === 'PUBLISH_INDEX_LIMIT' &&
      /"pages" \(\/pages\.json\) has a image\.src value of 1008 characters on page "cover" \(\/cover\)/.test(
        error.message,
      ),
  );
});

const WITH_PREFIX = { 'query.yaml': PICTURES, 'site.yaml': siteYaml(PREFIX) };

/** Another publisher does `other` right before the next write of a reference, so this one has to rebase. */
async function interleaved(site, armed, start, other) {
  const second = await site.another();
  armed.beforeCas = async () => done(await other(second));
  try {
    const result = await start();
    assert.ok(site.publisher.history(result.operationId).some(({ state }) => state === 'rebasing'));
    return result;
  } finally {
    second.close();
  }
}

/**
 * Path → the channel whose index it builds, and `run`, which starts from a site with an asset prefix and nothing
 * published, and leaves `cover` in that index. `prefix`: where the picture then is, when not under PREFIX on live.
 */
const PATHS = {
  publish: { channel: 'live', run: (site) => publish(site, ['cover']) },
  'a publication that rebases': {
    channel: 'live',
    run: async (site, armed) =>
      done(
        await interleaved(
          site,
          armed,
          () => site.publisher.publish({ ...by, pages: ['cover'] }),
          (second) => second.publish({ ...by, pages: ['plain'] }),
        ),
      ),
  },
  'a publication that rebases onto code with another prefix': {
    channel: 'live',
    prefix: '/other/_fw',
    run: async (site, armed) => {
      const start = () => site.publisher.publish({ ...by, pages: ['cover'] });
      const newPrefix = async (publisher) => {
        const codeRelease = await preparedCode({ ...site, publisher }, { 'site.yaml': siteYaml('/other/_fw') });
        return publisher.promoteCode({ ...by, codeRelease });
      };
      done(await interleaved(site, armed, start, newPrefix));
    },
  },
  'the recovery of a publication': {
    channel: 'live',
    run: async (site, armed) => {
      // The live write is lost, and its outcome cannot be read.
      armed.beforeCas = () => {
        site.store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'before', kind: 'ambiguous' });
        site.store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
      };
      const unknown = await site.publisher.publish({ ...by, pages: ['cover'] });
      assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
      await site.reopen();
      done((await site.publisher.recover()).operations[0]);
    },
  },
  unpublish: {
    channel: 'live',
    run: async (site) => {
      await publish(site, ['cover', 'plain']);
      done(await site.publisher.unpublish({ ...by, pages: ['plain'] }));
    },
  },
  'a code promotion': {
    channel: 'live',
    run: async (site) => {
      await publish(site, ['cover']);
      await releasedCode(site, { 'styles/styles.css': '/* new */\n' });
    },
  },
  'a code rollback': {
    channel: 'live',
    run: async (site) => {
      const { sr } = await releaseAt(site, 'live');
      await publish(site, ['cover']);
      await releasedCode(site, { 'site.yaml': siteYaml('/other/_fw') });
      done(await site.publisher.rollbackCode({ ...by, to: sr.code_release }));
    },
  },
  'a migration commit': {
    channel: 'live',
    run: async (site) => {
      const preview = await migrated(site);
      done(await site.publisher.commitMigration({ ...by, preview }));
    },
  },
  'a migration preview': { channel: 'preview', run: (site) => migrated(site) },
  'a full preview': { channel: 'preview', run: (site) => previewed(site) },
  'a selected preview': { channel: 'preview', run: (site) => previewed(site, ['cover']) },
  'a selected preview that rebases': {
    channel: 'preview',
    run: async (site, armed) =>
      done(
        await interleaved(
          site,
          armed,
          () => site.publisher.preview({ ...by, pages: ['cover'] }),
          (second) => second.preview({ ...by, pages: ['plain'] }),
        ),
      ),
  },
};

async function migrated(site) {
  await publish(site, ['plain']);
  const codeRelease = await preparedCode(site, { 'styles/styles.css': '/* new */\n' });
  const migration = await site.publisher.prepareMigration({ ...by, codeRelease, add: ['cover'] });
  done(migration);
  return migration.siteRelease;
}

for (const [name, { channel, prefix = channel === 'live' ? PREFIX : '', run }] of Object.entries(PATHS)) {
  const expected = channel === 'live' ? 'under the asset prefix' : 'at the root of the preview host';
  test(`${name}: the picture is ${expected}`, T, async () => {
    const armed = { beforeCas: null };
    const beforeCas = async () => {
      const once = armed.beforeCas;
      armed.beforeCas = null;
      await once?.();
    };
    await withSite({ code: WITH_PREFIX, hooks: { beforeCas } }, async (site) => {
      await run(site, armed);
      const image = (await recorded(site, channel))['/cover'];
      assert.match(image, MEDIA_URL, 'the entry has no prefix');
      assert.equal((await column(site, channel, 'image.src'))['/cover'], prefix + image);
    });
  });
}

test('init with the property builds an empty index of its version', T, async () => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), PICTURES);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'query config');
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  done(await publisher.init({}));
  const { sr } = await live(store);
  assert.deepEqual(sr.indexes[TARGET].columns, ['path', 'title', 'image', 'image.src']);
  const stored = await store.get(`indexes/sha256/${sr.indexes[TARGET].digest.slice('sha256:'.length)}`);
  assert.equal(JSON.parse(stored.body).extractor, 2);
  publisher.close();
});

test('pages published before the index had the property need no new publication, and no body is read', T, async () => {
  await withSite({ code: { 'query.yaml': queryOf(['title', 'image']) } }, async (site) => {
    await publish(site, ALL);
    const before = await releaseAt(site, 'live');
    const mark = site.store.log.length;
    await releasedCode(site, { 'query.yaml': PICTURES });
    const after = await releaseAt(site, 'live');
    assert.equal(after.sr.content_release, before.sr.content_release, 'the same pages');
    const urls = await column(site, 'live', 'image.src');
    assert.match(urls['/cover'], MEDIA_URL);
    assert.match(urls['/photo'], MEDIA_URL);
    const bodies = site.store.log.slice(mark).filter(([, key]) => key.includes('blobs/'));
    assert.deepEqual(bodies, []);
  });
});

test('a replaced catalogue picture: first in a new preview, then live, and only its index is purged', T, async () => {
  const scopes = [];
  const beforeCas = async ({ kind, invalidation }) => {
    if (kind === 'content_publish') scopes.push(invalidation.urls);
  };
  await withSite({ hooks: { beforeCas } }, async (site) => {
    await publish(site, ALL);
    const first = (await column(site, 'live', 'image.src'))['/cover'];
    const { cover: before } = await site.entries('live');
    await site.editor.replace(site.item, await picture(44, 22, COLOURS.blue));
    const preview = await previewed(site);
    const second = (await column(site, 'preview', 'image.src'))['/cover'];
    assert.match(second, MEDIA_URL);
    assert.notEqual(second, first);
    assert.equal((await column(site, 'live', 'image.src'))['/cover'], first, 'live is as it was');

    await publish(site, ['cover'], { expect: { preview } });
    assert.equal((await column(site, 'live', 'image.src'))['/cover'], second);
    assert.equal((await site.entries('live')).cover.body, before.body, 'only the picture URL changed');
    assert.deepEqual(scopes.at(-1), ['/cover', TARGET], `${TITLES} is not purged`);
  });
});

test('another asset prefix is a new release with new indexes; a full rollback brings both back', T, async () => {
  await withSite({ code: WITH_PREFIX }, async (site) => {
    await publish(site, ALL);
    const target = await releaseAt(site, 'live');
    const image = (await recorded(site, 'live'))['/cover'];
    await releasedCode(site, { 'site.yaml': siteYaml('/other/_fw') });
    const moved = await releaseAt(site, 'live');
    assert.equal((await column(site, 'live', 'image.src'))['/cover'], `/other/_fw${image}`);
    assert.notEqual(moved.sr.indexes[TARGET].digest, target.sr.indexes[TARGET].digest, 'a new ETag');
    assert.equal(moved.sr.indexes[TITLES].digest, target.sr.indexes[TITLES].digest);

    done(await site.publisher.rollback({ ...by, to: target.id }));
    const back = await releaseAt(site, 'live');
    assert.equal(back.sr.code_release, target.sr.code_release);
    assert.deepEqual(back.sr.indexes, target.sr.indexes);
    assert.equal((await column(site, 'live', 'image.src'))['/cover'], PREFIX + image);
  });
});

const TOKEN = 'index-preview-token-0123456789abcdef';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };

test('the URL of an index row, resolved against the host that served it, is the picture', T, async (t) => {
  await withSite({ code: WITH_PREFIX }, async (site) => {
    await publish(site, ALL);
    await site.editor.replace(site.item, await picture(44, 22, COLOURS.blue));
    await previewed(site);
    const channels = [
      ['live', {}, {}],
      ['preview', { authToken: TOKEN }, AUTH],
    ];
    for (const [channel, options, headers] of channels) {
      const server = await startOrigin({ store: site.store, site: 'test', port: 0, log() {}, channel, ...options });
      t.after(() => new Promise((resolve) => server.close(resolve)));
      const address = `http://127.0.0.1:${server.address().port}${TARGET}`;
      const sheet = await (await fetch(address, { headers })).json();
      const cover = sheet.data.find((row) => row.path === '/cover');
      assert.equal(cover['image.src'].startsWith(PREFIX), channel === 'live');
      const shown = await fetch(new URL(cover['image.src'], address), { headers });
      assert.equal(shown.status, 200, `${channel} ${cover['image.src']}`);
      assert.match(shown.headers.get('content-type'), /^image\//);
    }
  });
});
