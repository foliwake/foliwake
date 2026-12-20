// Bound pages and the code they go live with (structured-content.md §6.7, §6.8). A mapping change is not a rules
// change: a kept binding publishes on the new code. Without pending code the whole entry is compared, so changed
// HTML under equal source and bindings is refused. Code that changes the rules of a collection live pages are bound
// to is refused on every path that brings code live. The binding of a page that shows 50 collections with the
// longest names fits its cap. The retention walk names what retained channels bind.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';

import sharp from 'sharp';

import {
  codeOf,
  collection,
  done,
  entitySite,
  MODEL,
  page,
  preparedCode,
  previewed,
  publishReviewed,
  READY,
  ROWS,
  T,
} from './entity-site.js';

const QLD = 'In `events:qld-1859` it began.';
const evidenceOf = async (site, siteRelease) => site.json(`bindings/v1/evidence/${siteRelease}.json`);

test('a mapping change and an unrelated row edit: the old binding is kept and publishes on that code', T, async () => {
  const rows = ROWS.map((row) => ({ ...row, name: row.title }));
  const site = await entitySite({ pages: { history: QLD }, rows });
  try {
    const first = await previewed(site);
    done(await publishReviewed(site, ['history'], first));
    const bound = (await site.live('history')).metadata.entities;
    const renamed = await preparedCode(site, { config: collection({ fields: { title: 'name' } }) }, 'title from name');
    done(await site.publisher.promoteCode({ codeRelease: renamed, requestedBy: 'test' }));
    await site.writeRows(rows.map((row) => (row.id === 'nsw-1788' ? { ...row, name: 'NSW', title: 'NSW' } : row)));
    const second = await previewed(site, ['history']);
    assert.deepEqual((await site.preview('history')).metadata.entities, bound, 'the old pointer is kept');
    const mappingOf = async (sr) => (await evidenceOf(site, sr)).pages.history.entities.events.mapping;
    assert.notEqual(await mappingOf(second), await mappingOf(first), 'the evidence names the new mapping');
    done(await publishReviewed(site, ['history'], second));
    const live = await site.live('history');
    assert.deepEqual(live.metadata.entities, bound);
    assert.equal(live.metadata.compiled_with, renamed, 'published on the new code');
  } finally {
    await site.close();
  }
});

test('without pending code, changed HTML under equal source and bindings is refused', T, async () => {
  const site = await entitySite({ pages: { history: `${QLD}\n\n![A map](map.png)` } });
  try {
    const png = { create: { width: 40, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } } };
    await site.workspace.write('content/map.png', await sharp(png).png().toBuffer());
    const reviewed = await previewed(site);
    const entry = await site.preview('history');
    await site.reopen({ imageLoading: 'eager' }); // the same source and tables; other HTML
    const refused = await publishReviewed(site, ['history'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.equal(await site.live('history'), null);
    await site.reopen({});
    done(await publishReviewed(site, ['history'], reviewed));
    assert.deepEqual((await site.live('history')).metadata.entities, entry.metadata.entities);
  } finally {
    await site.close();
  }
});

test('code that changes the rules of bound live pages is refused on every path that brings code live', T, async () => {
  const site = await entitySite({ pages: { history: QLD } });
  try {
    const fields = MODEL.fields.map((f) => (f.name === 'title' ? { ...f, maxLength: 500 } : f));
    const longer = await preparedCode(site, { model: { ...MODEL, fields } }, 'longer titles');
    const original = (await site.json(`site-releases/${(await site.json('refs/live.json')).site_release}.json`))
      .code_release;
    done(await site.publisher.promoteCode({ codeRelease: longer, requestedBy: 'test' })); // nothing bound yet
    done(await publishReviewed(site, ['history'], await previewed(site)));
    const rolledBack = await site.publisher.rollbackCode({ to: original, requestedBy: 'test' });
    assert.equal(codeOf(rolledBack), 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(rolledBack));
    assert.match(rolledBack.message, /"events" \(live pages history\)/);
    const migration = await site.publisher.prepareMigration({ codeRelease: original, requestedBy: 'test' });
    assert.equal(codeOf(migration), 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(migration));
    const narrowed = await preparedCode(site, { config: collection({ rows: READY }) }, 'ready rows only');
    const promoted = await site.publisher.promoteCode({ codeRelease: narrowed, requestedBy: 'test' });
    assert.equal(codeOf(promoted), 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(promoted));
  } finally {
    await site.close();
  }
});

/** 50 collections with names of 32 characters, the most a site may have and the longest names. */
const LONG_NAMES = Array.from({ length: 50 }, (_, i) => `c${String(i).padStart(2, '0')}-${'x'.repeat(28)}`);

test(
  'the binding of a page that shows 50 collections with the longest names fits its cap and publishes',
  T,
  async () => {
    const body = LONG_NAMES.map((name) => `\`${name}:qld-1859\``).join(' ');
    const site = await entitySite({ pages: { history: body } });
    try {
      await site.workspace.git('rm', '-q', 'collections/events.json');
      await mkdir(site.workspace.file('collections'), { recursive: true });
      for (const name of LONG_NAMES) {
        const rows = { acknowledge: `every row of ${name} is public` };
        await site.workspace.write(`collections/${name}.json`, JSON.stringify({ ...collection(), rows }));
      }
      await site.workspace.commit('50 collections');
      const prepared = await site.publisher.prepareCode({ requestedBy: 'test' });
      done(prepared);
      done(await site.publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
      done(await publishReviewed(site, ['history'], await previewed(site)));
      const binding = (await site.live('history')).metadata.entities;
      assert.equal(Object.keys(binding.versions).length, 50);
      const bytes = Buffer.byteLength(JSON.stringify(binding));
      assert.ok(bytes > 5_000 && bytes <= 8_192, `${bytes} bytes`);
    } finally {
      await site.close();
    }
  },
);

test('the retention walk names the objects of live, history, the preview and its evidence', T, async () => {
  const site = await entitySite({ pages: { history: QLD } });
  try {
    done(await publishReviewed(site, ['history'], await previewed(site)));
    const first = (await site.live('history')).metadata.entities;
    await site.writeRows(ROWS.map((row) => ({ ...row, title: `${row.title}, later` })));
    await site.workspace.write('content/history.md', page('history', `${QLD} Again.`));
    const preview = await previewed(site);
    const now = (await site.preview('history')).metadata.entities;
    const roots = await site.publisher.bindingRoots();
    for (const { versions, uses } of [first, now]) {
      assert.ok(roots.keys.has(`bindings/v1/entities/uses/${uses.slice('sha256:'.length)}.json`));
      const id = versions.events;
      assert.ok(roots.keys.has(`collections/v1/versions/${id}.json`));
      const record = await site.json(`collections/v1/versions/${id}.json`);
      for (const blob of [record.rules, record.rows, record.index]) {
        assert.ok(roots.keys.has(`collections/v1/blobs/sha256/${blob.slice('sha256:'.length)}`));
      }
      assert.ok(roots.prefixes.has(`collections/v1/derivations/${id}/`));
    }
    assert.ok(roots.keys.has(`bindings/v1/evidence/${preview}.json`));
    for (const key of site.store.keys().filter((k) => k.startsWith('collections/v1/versions/'))) {
      assert.ok(roots.keys.has(key), `${key} is retained`);
    }
  } finally {
    await site.close();
  }
});
