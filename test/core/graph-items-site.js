// A real site for the storage graph with pictures of its media catalog: three pages published through core from pushed
// files, then one picture replaced and renamed, and one of the two pages that show it published again. So live binds two
// versions of one item. `remove` takes one stored object away, `damage` puts other bytes in its place.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { picture } from '../admin-ui/media-pictures.js';
import { page } from '../catalog/asset-site.js';
import { mediaSites, newRequest } from './media-site.js';

export const SITE = 'a';
const SOURCE = {
  id: 'content',
  plugin: 'cli-push',
  owns: ['/'],
  settings: { root: './state/a/pushed/content/current' },
};
const PAGES = {
  home: 'Open every day but Monday.\n\n![](asset:museum/harbour)',
  boats: 'Eleven boats.\n\n![](asset:museum/harbour)\n\n![The dunes](asset:museum/dunes)',
  charts: 'Charts from 1780 on.\n\n![The night sky](asset:museum/night)',
};

export async function graphItemsSite() {
  const t = await mediaSites({ ids: [SITE], sources: [SOURCE] });
  const core = t.operator;
  const finished = async (accepted) => {
    const done = await core.operations.wait({ site: SITE, id: accepted.id, until: 'commit', timeoutMs: 120_000 });
    assert.equal(done.state, 'succeeded', JSON.stringify([done.error, done.result]));
    return done;
  };
  const create = async (name, alt) => {
    const file = await t.upload(SITE, await picture(name));
    const input = { site: SITE, request: newRequest(), path: `museum/${name}`, title: `The ${name}`, file, alt };
    return (await core.media.create(input)).item;
  };
  const change = (item) => ({ site: SITE, request: newRequest(), item: `~${item.id}`, rev: item.rev });

  async function push(pages) {
    const selected = (await core.sources.list({ site: SITE })).sources[0].selected?.snapshot ?? null;
    const files = Object.entries(pages).map(([id, body]) => {
      return { path: `${id}.md`, data: Buffer.from(page(id, body)).toString('base64') };
    });
    await finished(await core.sources.push({ site: SITE, source: 'content', files, expect: { selected } }));
  }

  /** Previews the whole site, and puts `pages` of that preview live. */
  async function publish(pages) {
    const before = (await core.sites.status({ site: SITE })).preview?.site_release ?? null;
    await finished(await core.channels.preview({ site: SITE, pages: null, expect: { preview: before } }));
    const { preview } = await core.sites.status({ site: SITE });
    await finished(await core.channels.publish({ site: SITE, pages, expect: { preview: preview.site_release } }));
  }

  /** Changes the stored row of `key` behind the back of the engine. */
  function tamper(sql, ...values) {
    const db = new DatabaseSync(path.join(t.project.root, `storage/site-${SITE}/foliwake-store.sqlite`));
    try {
      assert.equal(db.prepare(sql).run(...values).changes, 1);
    } finally {
      db.close();
    }
  }

  const items = { harbour: await create('harbour', 'A red boat.'), dunes: await create('dunes', 'The dunes.') };
  items.night = await create('night', 'The night sky.');
  await push(PAGES);
  await publish(Object.keys(PAGES));
  const file = await t.upload(SITE, await picture('market'));
  const replaced = (await core.media.addVersion({ ...change(items.harbour), file })).item;
  items.harbour = (await core.media.move({ ...change(replaced), to: 'museum/old-harbour' })).item;
  await publish(['home']);

  return {
    ...t,
    items,
    remove: (key) => tamper('DELETE FROM objects WHERE key = ?', key),
    damage: (key) => tamper('UPDATE objects SET bytes = ? WHERE key = ?', Buffer.from('{}'), key),
  };
}
