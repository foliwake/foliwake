// Releases written straight into filesystem storage for `channels.changes` with `detail`: pages with items of the
// media catalog, data files and stored pictures, without a build and without a catalog. Not a test file.
import { createHash } from 'node:crypto';

import { usesKey } from '../../dist/bindings/store.js';
import { newItemId } from '../../dist/catalog/index.js';
import { createCaller } from '../../dist/core/index.js';
import { openStore } from '../../dist/store/index.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { asRole } from './helpers.js';
import { pagesTreeSite } from './pages-tree-site.js';

const READS = new Set(['get', 'head', 'readBounded']);

export const newItem = () => newItemId({ org: 'acme', site: 'acme' });
export const sha = (text) => createHash('sha256').update(text).digest('hex');

const EXT_OF = { image: ['png', 'private'], audio: ['mp3', 'media'] };

const versionOf = (name, kind) => {
  const [ext, keyClass] = EXT_OF[kind];
  return { sha256: sha(name), ext, kind, bytes: 10, class: keyClass };
};

/** `metadata.assets` of a page that uses `names` (`<item>@<n>`), one place each, and its uses record. */
export function assetsOf(names, kind = 'image', more = {}) {
  const uses = names.map((to, at) => ({
    occ: `body:${kind === 'image' ? 'image' : 'file'}:${at + 1}`,
    as: `asset:~${to.split('@')[0]}`,
    use: kind === 'image' ? 'image' : 'file',
    to,
    took: {},
    ...more,
  }));
  const record = canonicalBytes({ schema: 'asset-uses/1', uses });
  const versions = Object.fromEntries(names.map((name) => [name, versionOf(name, kind)]));
  return { assets: { versions, uses: digestBytes(record) }, record };
}

/** The rows of the linked files of Media in `metadata.files`. */
export const linkedFiles = (names, kind) =>
  Object.fromEntries(
    names.map((name) => {
      const { class: _class, ...file } = versionOf(name, kind);
      return [`asset:~${name}`, { ...file, type: 'audio/mpeg' }];
    }),
  );

/** A data file of the source as an entry records it. */
export const dataFile = (text, more = {}) => ({
  sha256: sha(text),
  ext: 'geojson',
  kind: 'geojson',
  type: 'application/geo+json',
  bytes: text.length,
  ...more,
});

/** What a test puts into every row of a uses record; undefined: the row lacks it. */
function usesFacts(options) {
  const facts = ['occ', 'use'].filter((name) => Object.hasOwn(options, name));
  return Object.fromEntries(facts.map((name) => [name, options[name] ?? null]));
}

export async function releaseDetailSite() {
  const site = await pagesTreeSite();
  const { store } = site.acme;

  /** A page that shows `items`; `isKept: false` leaves its uses record out of the store. */
  async function page(id, options = {}) {
    const { items = [], kind = 'image', files, isKept = true, path = `/${id}`, ...more } = options;
    const linked = kind === 'image' ? {} : linkedFiles(items, kind);
    const all = { ...files, ...linked };
    const bindings = files === undefined && kind === 'image' ? {} : { files: all };
    const copies = Object.values(linked).map(({ sha256, ext }) => `media/${sha256}.${ext}`);
    if (items.length > 0) {
      const { assets, record } = assetsOf(items, kind, usesFacts(options));
      if (isKept) await store.putCreateOnly(usesKey('assets', assets.uses), Buffer.from(record), 'application/json');
      bindings.assets = assets;
    }
    // Another set of items is another text of the page, and other HTML.
    const body = sha(JSON.stringify([items, files ?? null, more.text ?? null]));
    const media = [...new Set([...(more.media ?? []), ...copies])];
    return { id, path, title: id, body, source: sha(more.text ?? 'text'), bindings, ...more, media };
  }

  const as = (role = 'author') => createCaller(site.runtime, { grant: asRole('acme', role) });

  /** Writes both releases and answers the changes with `detail`. */
  async function changes(live, preview, { liveOptions, previewOptions, input = {} } = {}) {
    if (live !== null) await site.acme.release('live', live, liveOptions);
    const id = await site.acme.release('preview', preview, previewOptions);
    return as().channels.changes({ site: 'acme', preview: id, detail: true, ...input });
  }

  /** The store of the site as another handle: reads call `onGet` first; every other call calls `onOther`. */
  async function watched(onGet, onOther = () => {}) {
    const { store: config } = await site.runtime.siteSettings('acme');
    const real = openStore(config);
    const call =
      (name) =>
      async (key, ...rest) => {
        await (READS.has(name) ? onGet : onOther)(key, name);
        return real[name](key, ...rest);
      };
    return new Proxy(real, { get: (target, name) => (typeof target[name] === 'function' ? call(name) : target[name]) });
  }

  return { ...site, page, as, changes, watched };
}

/** The compared page `id` of an answer. */
export const pageIn = (answer, id) => answer.detail.pages.find((page) => page.id === id);

export const codesOf = (answer) => answer.detail.warnings.map(({ code, page }) => (page ? `${code} ${page}` : code));
