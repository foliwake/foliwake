// A site for the tests of the computed index properties `image.src` and `image.srcset`: one page with a picture of the
// media catalog, one with a picture of its own folder and one without, and the releases of its code. Not a test file:
// the tests import it.
import assert from 'node:assert/strict';

import { indexKey, parseIndexObject } from '../../dist/publish/indexes.js';
import { assetSite, done, picture } from '../catalog/asset-site.js';

export const by = { requestedBy: 'test' };
export const TARGET = '/pages.json';
export const TITLES = '/titles.json';
export const PREFIX = '/news/_fw';
export const COLOURS = { red: { r: 200, g: 10, b: 10 }, blue: { r: 10, g: 10, b: 200 } };
export const COVER = 'image: asset:garden/mulch\n';
export const PHOTO = 'image: ./images/road.jpg\n';

/** query.yaml with an index of pictures, and one of titles only. */
export const queryOf = (properties) => `version: 1
indices:
  pages:
    include: ["/cover", "/photo", "/plain"]
    target: ${TARGET}
    properties: [${properties.join(', ')}]
  titles:
    include: ["/**"]
    target: ${TITLES}
    properties: [title]
`;
export const PICTURES = queryOf(['title', 'image', 'image.src']);
export const siteYaml = (prefix) => `version: 1\ndelivery:\n  assetPrefix: ${prefix}\n`;

/** Commits the given files of the site code (name → text) and prepares them; returns the code release. */
export async function preparedCode(site, files) {
  for (const [name, text] of Object.entries(files)) await site.workspace.write(name, text);
  await site.workspace.commit('new code');
  const prepared = await site.publisher.prepareCode(by);
  done(prepared);
  return prepared.codeRelease;
}

/** The same, made live; returns the code release. */
export async function releasedCode(site, files) {
  const codeRelease = await preparedCode(site, files);
  done(await site.publisher.promoteCode({ ...by, codeRelease }));
  return codeRelease;
}

/**
 * The site with live `code` files, nothing published yet, and the red picture `garden/mulch` in its catalog; `options`:
 * more settings of its publisher.
 */
export async function pictureSite({ code = { 'query.yaml': PICTURES }, hooks = {}, options = {} } = {}) {
  const pages = { cover: 'Text of the cover.', photo: 'Text of the photo.', plain: 'No picture.' };
  const site = await assetSite({ pages, options: { ...options, hooks } });
  await site.write('cover', pages.cover, COVER);
  await site.write('photo', pages.photo, PHOTO);
  const item = await site.editor.create('garden/mulch', await picture(40, 20, COLOURS.red), { en: 'Mulch.' });
  await releasedCode(site, code);
  return Object.assign(site, { item });
}

export const publish = async (site, pages, more = {}) => done(await site.publisher.publish({ ...by, pages, ...more }));

/** The release a reference names, with its record. */
export async function releaseAt(site, channel) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const ref = await site.json(`refs/${channel}.json`);
  return { id: ref.site_release, sr: await site.json(`${prefix}site-releases/${ref.site_release}.json`), prefix };
}

/** An index of the release a reference names: its stored object. */
export async function indexAt(site, channel, target = TARGET) {
  const { sr, prefix } = await releaseAt(site, channel);
  const object = await site.store.get(indexKey(sr.indexes[target].digest, prefix));
  assert.equal(object.status, 'ok', `${channel} ${target}`);
  return parseIndexObject(object.body);
}

/** The cells of one column by page path. */
export async function column(site, channel, name) {
  const { columns, rows } = await indexAt(site, channel);
  const at = columns.indexOf(name);
  return Object.fromEntries(rows.map((row) => [row[0], row[at]]));
}

/** The picture URL each page's entry records. */
export async function recorded(site, channel) {
  const entries = await site.entries(channel);
  return Object.fromEntries(Object.values(entries).map((entry) => [`/${entry.page_id}`, entry.metadata.image]));
}
